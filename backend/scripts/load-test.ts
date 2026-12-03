import { io, type Socket } from 'socket.io-client'

// The load test: how many chat messages a second Snap can deliver live, and how
// fast. "Delivered" means the friend's socket received the push, not just that
// POST /messages answered 201.
//
//   load-users.ts create 100 < password > users.json   (on the server, see that file)
//   LOAD_BASE_URL=https://<host> LOAD_USERS_FILE=users.json LOAD_PASSWORD_FILE=password \
//     bun scripts/load-test.ts
//
// Every user opens one socket, like an open app. Then messages go out at a
// fixed rate in steps (10, 25, 50, … a second), whether or not the server keeps
// up: waiting for each answer would hide an overloaded server by slowing the
// sender down, instead of showing it as growing delivery times.
//
//   delivery time = the recipient's socket received it − just before the send
//
// Both moments are measured here, on one clock. Each message's text carries the
// run and a number, so a push can be matched even if it arrives before the HTTP
// answer (it can: the push goes out as soon as the message is saved).
//
// Settings (environment):
//   LOAD_BASE_URL       required, e.g. https://snap.example.com
//   LOAD_USERS_FILE     required, the JSON from load-users.ts create (run + pairs)
//   LOAD_PASSWORD_FILE  required, the run's throwaway password (the file piped into create)
//   LOAD_STEPS          messages a second per step   (default 10,25,50,100,200,400)
//   LOAD_STEP_SECONDS   length of each step          (default 60)
//   LOAD_REPORT         where to write the JSON report (optional)
//   BUN_CONFIG_MAX_HTTP_REQUESTS  Bun's own cap on open connections; set it (32 works)
//
// Why the cap: by default Bun's fetch opens a new HTTPS connection for every request
// that has to wait, up to 256, and closes them again when idle. Each new one is a TLS
// handshake at the proxy. On the live server, 223 new connections in 5 s cost Traefik
// more than a whole core and made the test measure handshakes instead of Snap. Real
// phones keep one long-lived connection each. With a cap, extra requests wait briefly
// on this machine instead, and that wait still counts in the delivery time. Before
// each step, a burst of requests opens the whole pool, so no step starts with handshakes.

type Users = { run: string; pairs: [string, string][] }
type Tokens = { access: string; refresh: string; at: number }
type Sent = {
    seq: number
    step: number
    second: number       // seconds since the run started, for the timeline
    scheduledAt: number  // when the fixed rate said this message was due
    sentAt: number       // just before fetch(), on performance.now()
    recipient: string
    httpStatus?: number  // 0 = no answer (network error or timeout)
    httpMs?: number
    deliveredMs?: number // push to the recipient minus sentAt
}

const BASE_URL = required('LOAD_BASE_URL').replace(/\/$/, '')
const USERS: Users = JSON.parse(await Bun.file(required('LOAD_USERS_FILE')).text())
const PASSWORD = (await Bun.file(required('LOAD_PASSWORD_FILE')).text()).replace(/\r?\n$/, '')
const STEPS = (process.env.LOAD_STEPS ?? '10,25,50,100,200,400').split(',').map(Number)
const STEP_SECONDS = Number(process.env.LOAD_STEP_SECONDS ?? 60)
const DELIVERY_TIMEOUT_MS = 5_000   // a push later than this counts as not delivered
const HTTP_TIMEOUT_MS = 10_000
const MAX_IN_FLIGHT = 2_000         // the generator's own safety limit
const POOL = Number(process.env.BUN_CONFIG_MAX_HTTP_REQUESTS ?? 256)
// "Saturated": the step where the server stops keeping up. "Hard stop": no next step.
const SATURATED = { p95Ms: 1_000, failedShare: 0.01 }
const HARD_STOP = { p95Ms: 2_000, failedShare: 0.05 }

const tag = `zzt ${USERS.run}`
const tokens = new Map<string, Tokens>()
const sockets = new Map<string, Socket>()
const sent: Sent[] = []
const socketEvents: { user: string; event: 'disconnect' | 'connect'; at: number }[] = []
const timeline: { second: number; connected: number }[] = []
let inFlight = 0
// Requests open at once in the current step. More than POOL means some waited on this
// machine for a connection. One brief spike says little; if requests were waiting for
// more than 5 % of the step, the generator, not Snap, set the pace.
let stepMaxInFlight = 0
let stepTicks = 0
let stepWaitingTicks = 0
const GENERATOR_LIMITED_SHARE = 0.05
let skipped = 0
let stopRequested = false
const runStart = performance.now()

function required(name: string): string {
    const value = process.env[name]
    if (!value) throw new Error(`Set ${name}`)
    return value
}

function percentile(sorted: number[], q: number): number | null {
    if (sorted.length === 0) return null
    return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!
}

async function post(path: string, body: unknown, token?: string): Promise<Response> {
    return fetch(`${BASE_URL}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    })
}

// Run `work` over `items`, at most `limit` at a time.
async function inBatches<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
    for (let i = 0; i < items.length; i += limit) await Promise.all(items.slice(i, i + limit).map(work))
}

// ── Step 1: Baseline: the network round trip, so the results can be read against it ──

async function baselineRtt(): Promise<number | null> {
    const times: number[] = []
    for (let i = 0; i < 20; i++) {
        const t = performance.now()
        const res = await fetch(`${BASE_URL}/health`, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) })
        await res.arrayBuffer()
        if (res.ok) times.push(performance.now() - t)
    }
    return percentile(times.sort((a, b) => a - b), 0.5)
}

// Open the whole connection pool before measuring: POOL requests at once. Only with a
// cap set: without one this burst would itself open up to 256 connections.
async function warmPool(): Promise<void> {
    if (!process.env.BUN_CONFIG_MAX_HTTP_REQUESTS) return
    await Promise.all(Array.from({ length: POOL }, () =>
        fetch(`${BASE_URL}/health`, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) }).then((r) => r.arrayBuffer()).catch(() => {})))
}

// ── Step 2: Log every user in, a few at a time (each login is a bcrypt check) ──

async function login(username: string): Promise<void> {
    const res = await post('/login', { username, password: PASSWORD })
    const body = (await res.json()) as { tokens?: { access_token: string; refresh_token: string } }
    if (res.status !== 200 || !body.tokens) throw new Error(`login failed for ${username}: HTTP ${res.status}`)
    tokens.set(username, { access: body.tokens.access_token, refresh: body.tokens.refresh_token, at: Date.now() })
}

// Access tokens live 15 minutes. Before each step, renew any older than 10.
async function refreshOldTokens(): Promise<void> {
    const old = [...tokens.entries()].filter(([, t]) => Date.now() - t.at > 10 * 60_000)
    await inBatches(old, 10, async ([username, t]) => {
        const res = await post('/refresh', { refresh_token: t.refresh })
        const body = (await res.json()) as { tokens?: { access_token: string; refresh_token: string } }
        if (res.status !== 200 || !body.tokens) throw new Error(`refresh failed for ${username}: HTTP ${res.status}`)
        tokens.set(username, { access: body.tokens.access_token, refresh: body.tokens.refresh_token, at: Date.now() })
    })
}

// ── Step 3: One socket per user, like an open app ──

function connect(username: string): Promise<void> {
    return new Promise((resolve, reject) => {
        const socket = io(BASE_URL, {
            transports: ['websocket'],
            // A function, so a reconnect (after a crashed copy) sends the current token.
            auth: (cb) => cb({ token: tokens.get(username)!.access }),
            reconnection: false,
            rejectUnauthorized: process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0',
        })
        socket.on('message_received', (message: { body: string; recipient_username: string }) => {
            // The sender's own socket gets the same push (for their other devices): skip it.
            if (message.recipient_username !== username || !message.body.startsWith(tag)) return
            const item = sent[Number(message.body.slice(tag.length + 1))]
            if (item && item.deliveredMs === undefined) item.deliveredMs = performance.now() - item.sentAt
        })
        socket.once('connect_error', (error) => { socket.close(); reject(error) })
        socket.once('connect', () => {
            socket.removeAllListeners('connect_error')
            socket.io.reconnection(true) // after the first handshake, reconnect like the app
            socket.on('disconnect', () => socketEvents.push({ user: username, event: 'disconnect', at: performance.now() }))
            socket.on('connect', () => socketEvents.push({ user: username, event: 'connect', at: performance.now() }))
            sockets.set(username, socket)
            resolve()
        })
    })
}

const connectedCount = () => [...sockets.values()].filter((s) => s.connected).length

// Was this user's socket down at some moment in [from, to]? Sockets start connected.
function wasOffline(user: string, from: number, to: number): boolean {
    let connected = true
    for (const e of socketEvents) {
        if (e.user !== user) continue
        if (e.at > to) break
        if (e.at < from) connected = e.event === 'connect'
        else if (e.event === 'disconnect') return true
    }
    return !connected
}

// ── Step 4: Send at a fixed rate, without waiting for answers ──

function send(seq: number, step: number, scheduledAt: number): void {
    const pairs = USERS.pairs
    const pair = pairs[seq % pairs.length]!
    // Alternate the direction each round, so both people in a pair send.
    const [from, to] = Math.floor(seq / pairs.length) % 2 === 0 ? pair : [pair[1], pair[0]]
    const sentAt = performance.now()
    const item: Sent = { seq, step, second: Math.floor((sentAt - runStart) / 1000), scheduledAt, sentAt, recipient: to }
    sent[seq] = item
    inFlight++
    if (inFlight > stepMaxInFlight) stepMaxInFlight = inFlight
    post(`/messages/${to}`, { body: `${tag} ${seq}` }, tokens.get(from)!.access)
        .then(async (res) => { await res.arrayBuffer(); item.httpStatus = res.status })
        .catch(() => { item.httpStatus = 0 })
        .finally(() => { item.httpMs = performance.now() - sentAt; inFlight-- })
}

async function runStep(step: number, rate: number): Promise<void> {
    stepMaxInFlight = 0
    stepTicks = 0
    stepWaitingTicks = 0
    const start = performance.now()
    const end = start + STEP_SECONDS * 1000
    const total = Math.round(rate * STEP_SECONDS)
    let due = 0
    // Every 5 ms: send every message whose time has come. Message k is due k / rate
    // seconds into the step, so message 0 goes at once and the step sends exactly
    // rate × STEP_SECONDS messages.
    while (!stopRequested && due < total) {
        const elapsedSeconds = (performance.now() - start) / 1000
        while (due < total && due <= elapsedSeconds * rate) {
            const scheduledAt = start + (due * 1000) / rate
            due++
            if (inFlight >= MAX_IN_FLIGHT) { skipped++; continue }
            send(sent.length, step, scheduledAt)
        }
        stepTicks++
        if (inFlight > POOL) stepWaitingTicks++
        if (due < total) await Bun.sleep(5)
    }
    while (!stopRequested && performance.now() < end) await Bun.sleep(5) // keep each step STEP_SECONDS long
    // Let the last messages finish: answers, and pushes up to the delivery timeout.
    const drainEnd = performance.now() + DELIVERY_TIMEOUT_MS
    while (performance.now() < drainEnd && (inFlight > 0 || sent.some((s) => s.step === step && s.httpStatus === 201 && s.deliveredMs === undefined))) {
        await Bun.sleep(100)
    }
}

// ── Step 5: What each step measured ──

type StepResult = ReturnType<typeof summarize>

function summarize(step: number, rate: number, cpuStart: NodeJS.CpuUsage, wallStart: number, skippedAtStart: number) {
    const items = sent.filter((s) => s.step === step)
    const delivered = items.filter((s) => s.deliveredMs !== undefined && s.deliveredMs <= DELIVERY_TIMEOUT_MS)
    const deliveryTimes = delivered.map((s) => s.deliveredMs!).sort((a, b) => a - b)
    const httpTimes = items.filter((s) => s.httpStatus === 201).map((s) => s.httpMs!).sort((a, b) => a - b)
    const lag = items.map((s) => s.sentAt - s.scheduledAt).sort((a, b) => a - b)
    const cpu = process.cpuUsage(cpuStart)
    const wallMs = performance.now() - wallStart
    const failed = items.length - delivered.length
    // Saved (201) but not pushed because the recipient's socket was down at the time:
    // not lost for the user, the app refetches what it missed when its socket comes back.
    const deliveredSet = new Set(delivered)
    const missedWhileOffline = items.filter((s) => s.httpStatus === 201 && !deliveredSet.has(s) &&
        wasOffline(s.recipient, s.sentAt, s.sentAt + DELIVERY_TIMEOUT_MS)).length
    const p95 = percentile(deliveryTimes, 0.95)
    // The stop rules judge the server's load, so pushes missed only because the
    // recipient was offline (a crashed copy) don't count against it.
    const failedShare = (failed - missedWhileOffline) / Math.max(1, items.length)
    return {
        step,
        targetPerSecond: rate,
        sent: items.length,
        httpOk: items.filter((s) => s.httpStatus === 201).length,
        http4xx: items.filter((s) => s.httpStatus !== undefined && s.httpStatus >= 400 && s.httpStatus < 500).length,
        http5xx: items.filter((s) => s.httpStatus !== undefined && s.httpStatus >= 500).length,
        httpNoAnswer: items.filter((s) => s.httpStatus === 0).length,
        delivered: delivered.length,
        notDelivered: failed,
        notDeliveredRecipientOffline: missedWhileOffline,
        deliveredPerSecond: Math.round((delivered.length / STEP_SECONDS) * 10) / 10,
        deliveryMs: { p50: percentile(deliveryTimes, 0.5), p95, p99: percentile(deliveryTimes, 0.99), max: deliveryTimes.at(-1) ?? null },
        httpMs: { p50: percentile(httpTimes, 0.5), p95: percentile(httpTimes, 0.95) },
        // If the generator itself falls behind, the numbers describe this Mac, not Snap.
        generatorLagMsP95: percentile(lag, 0.95),
        generatorCpuPercent: Math.round(((cpu.user + cpu.system) / 1000 / wallMs) * 100),
        skippedByGenerator: skipped - skippedAtStart,
        maxInFlight: stepMaxInFlight,
        waitingShare: Math.round((stepWaitingTicks / Math.max(1, stepTicks)) * 1000) / 1000,
        generatorLimited: stepWaitingTicks / Math.max(1, stepTicks) > GENERATOR_LIMITED_SHARE,
        socketsConnectedAtEnd: connectedCount(),
        stoppedEarly: stopRequested,
        saturated: (p95 ?? Infinity) > SATURATED.p95Ms || failedShare > SATURATED.failedShare,
        hardStop: (p95 ?? Infinity) > HARD_STOP.p95Ms || failedShare > HARD_STOP.failedShare,
    }
}

function printRow(r: StepResult): void {
    const ms = (v: number | null) => (v === null ? '-' : String(Math.round(v))).padStart(6)
    console.log(
        `${String(r.targetPerSecond).padStart(7)}/s ${String(r.sent).padStart(6)} ${String(r.httpOk).padStart(6)} ` +
        `${String(r.http5xx + r.httpNoAnswer).padStart(5)} ${String(r.delivered).padStart(7)} ${String(r.deliveredPerSecond).padStart(8)} ` +
        `${ms(r.deliveryMs.p50)}${ms(r.deliveryMs.p95)}${ms(r.deliveryMs.p99)}${ms(r.deliveryMs.max)} ` +
        `${ms(r.generatorLagMsP95)} ${String(r.generatorCpuPercent).padStart(5)}% ${String(r.socketsConnectedAtEnd).padStart(4)} ${String(r.maxInFlight).padStart(7)} ${String(Math.round(r.waitingShare * 100)).padStart(4)}%` +
        `${r.generatorLimited ? '  🐢 generator-limited: requests waited for a connection' : ''}` +
        `${r.notDeliveredRecipientOffline ? `  (${r.notDeliveredRecipientOffline} not pushed: recipient offline, saved)` : ''}` +
        `${r.stoppedEarly ? '  ⏹ stopped early' : r.hardStop ? '  ⛔ hard stop' : r.saturated ? '  ⚠️ saturated' : ''}`,
    )
}

// ── The run ──

process.on('SIGINT', () => { stopRequested = true; console.error('\n⏹  Stopping now: no more sends, waiting for the last answers and pushes…') })

const users = USERS.pairs.flat()
console.log(`🔧 ${users.length} users in ${USERS.pairs.length} pairs, steps ${STEPS.join(', ')}/s × ${STEP_SECONDS} s, against ${BASE_URL}`)
console.log(process.env.BUN_CONFIG_MAX_HTTP_REQUESTS
    ? `🔗 At most ${POOL} HTTP connections, opened before each step`
    : '⚠️  BUN_CONFIG_MAX_HTTP_REQUESTS is not set: fetch may open up to 256 connections, and the test then measures TLS handshakes instead of Snap')
const rttMs = await baselineRtt()
console.log(`📶 Round trip to /health: ${rttMs === null ? 'no answer' : `${Math.round(rttMs)} ms`} (p50 of 20)`)
await inBatches(users, 5, login)
console.log(`🔑 ${tokens.size} users logged in`)
await inBatches(users, 20, connect)
console.log(`🔌 ${connectedCount()} sockets connected`)
const sampler = setInterval(() => {
    timeline.push({ second: Math.floor((performance.now() - runStart) / 1000), connected: connectedCount() })
}, 1000)

console.log('\n   target   sent   201s  5xx+  delivered  per s    p50   p95   p99   max  gen-lag  gen-CPU sockets in-flight waiting  (delivery ms)')
const results: StepResult[] = []
for (const [i, rate] of STEPS.entries()) {
    if (stopRequested) break
    await refreshOldTokens()
    await warmPool()
    const cpuStart = process.cpuUsage()
    const wallStart = performance.now()
    const skippedAtStart = skipped
    await runStep(i, rate)
    const result = summarize(i, rate, cpuStart, wallStart, skippedAtStart)
    results.push(result)
    printRow(result)
    if (result.hardStop) break
}
clearInterval(sampler)

// How long sockets were gone: from each disconnect to that user's next connect.
const outages: number[] = []
for (const [i, e] of socketEvents.entries()) {
    if (e.event !== 'disconnect') continue
    const back = socketEvents.slice(i + 1).find((x) => x.user === e.user && x.event === 'connect')
    outages.push(back ? back.at - e.at : Infinity)
}
const sorted = outages.sort((a, b) => a - b)
const socketSummary = { disconnects: outages.length, neverBack: outages.filter((o) => o === Infinity).length, longestMs: sorted.at(-1) ?? null }
if (outages.length) {
    console.log(`\n🔁 Socket drops: ${socketSummary.disconnects}; never back: ${socketSummary.neverBack}; longest gap: ${Math.round(socketSummary.longestMs!)} ms`)
}

// Per second of the whole run: sent, answered 201, failed, delivered (by send second), sockets connected.
const perSecond = new Map<number, { sent: number; ok: number; failed: number; delivered: number }>()
for (const s of sent) {
    const b = perSecond.get(s.second) ?? { sent: 0, ok: 0, failed: 0, delivered: 0 }
    b.sent++
    if (s.httpStatus === 201) b.ok++
    else b.failed++
    if (s.deliveredMs !== undefined && s.deliveredMs <= DELIVERY_TIMEOUT_MS) b.delivered++
    perSecond.set(s.second, b)
}
const report = {
    run: USERS.run,
    baseUrl: BASE_URL,
    startedAt: new Date(Date.now() - (performance.now() - runStart)).toISOString(),
    users: users.length,
    stepSeconds: STEP_SECONDS,
    maxHttpConnections: process.env.BUN_CONFIG_MAX_HTTP_REQUESTS ? POOL : null,
    rttMs,
    steps: results,
    sockets: socketSummary,
    timeline: timeline.map((t) => ({ ...t, ...(perSecond.get(t.second) ?? { sent: 0, ok: 0, failed: 0, delivered: 0 }) })),
}
if (process.env.LOAD_REPORT) await Bun.write(process.env.LOAD_REPORT, JSON.stringify(report, null, 2))
for (const socket of sockets.values()) socket.close()
console.log(`\n✅ Done${process.env.LOAD_REPORT ? `: report in ${process.env.LOAD_REPORT}` : ''}`)
process.exit(0)
