import type { FastifyInstance } from 'fastify'

type ReadinessChecks = {
    postgres: () => Promise<boolean>
    rabbitmq: () => boolean
    relay: () => boolean
    draining: () => boolean
    /** When this copy started, in ms since 1970 (Date.now()). */
    startedAt: number
    /** How long a new copy waits to be fully ready before it takes traffic anyway. */
    maxStartupWaitMs: number
    /** The clock, replaceable in tests. */
    now?: () => number
}

export default async function healthRoutes(server: FastifyInstance, checks: ReadinessChecks) {
    const now = checks.now ?? Date.now

    // Step 1: Is this copy fully working: Postgres answers, and RabbitMQ and this
    // copy's relay are up, so its live pushes reach phones on the other copies.
    async function readiness() {
        const postgres = await checks.postgres()
        const rabbitmq = checks.rabbitmq()
        const relay = rabbitmq && checks.relay()
        return { ready: postgres && rabbitmq && relay, postgres, rabbitmq, relay }
    }

    // Step 2: The startup gate. A copy that just (re)started can answer HTTP about
    // 0.3 s before RabbitMQ is connected, and anything sent through it then would
    // not be pushed live. So a new copy takes traffic only once it has been fully
    // ready. After that the gate stays open: a later Postgres or RabbitMQ outage
    // must not take every copy out at once (the API still serves HTTP without
    // RabbitMQ). And if a copy is still not ready after maxStartupWaitMs, it takes
    // traffic anyway, so a broker outage can't keep a restarted copy out for good.
    let started = false
    async function startedUp(): Promise<boolean> {
        if (started) return true
        const state = await readiness()
        const waitedMs = now() - checks.startedAt
        if (state.ready) {
            started = true
            server.log.info({ waitedMs }, '✅ Ready, taking traffic')
        } else if (waitedMs >= checks.maxStartupWaitMs) {
            started = true
            server.log.warn(
                { waitedMs, postgres: state.postgres, rabbitmq: state.rabbitmq, relay: state.relay },
                '⚠️ Not fully ready, taking traffic anyway'
            )
        }
        return started
    }

    // Liveness: is the process up. Never touches Postgres or RabbitMQ.
    server.get('/health', async () => ({ status: 'ok' }))

    // Rotation: Docker's health check and Traefik's both call this. 503 takes the
    // copy out: while it drains before stopping, or before its gate opens.
    server.get('/health/traffic', async (_request, reply) => {
        if (checks.draining()) return reply.code(503).send({ status: 'draining' })
        if (!(await startedUp())) return reply.code(503).send({ status: 'starting' })
        return reply.code(200).send({ status: 'ok' })
    })

    server.get('/health/ready', async (_request, reply) => {
        const { ready, postgres, rabbitmq, relay } = await readiness()

        return reply.code(ready ? 200 : 503).send({
            status: ready ? 'ready' : 'not ready',
            postgres: postgres ? 'up' : 'down',
            rabbitmq: rabbitmq ? 'up' : 'down',
            relay: relay ? 'up' : 'down',
        })
    })
}
