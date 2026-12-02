import { randomBytes } from 'node:crypto'
import { sql } from 'bun'
import { hashPassword } from '../src/utils/password'

// Test users for the load test (scripts/load-test.ts), made and removed here,
// straight in the database:
//
//   bun scripts/load-users.ts create 100 < password-file
//                                          → 100 users in 50 mutual-friend pairs
//   bun scripts/load-users.ts remove       → every load-test user, with their
//                                             messages and friendships
//
// Why not POST /register: it needs the secret registration code, and its rate
// limit (20 a minute per IP and copy) would make 100 users take minutes. On the
// server this runs in the tools image, which already has the database settings:
//
//   docker compose … run --rm --no-deps -T e2e bun scripts/load-users.ts create 100
//
// The run's throwaway password comes in on stdin and never goes out: whoever runs
// the load test makes it, keeps it in a private file and pipes it in. Not an
// environment variable, which `docker inspect` would show. `create` prints one
// line of JSON on stdout (the run and the pairs) and its messages on stderr.

const PREFIX = 'zzt_load_'
// LIKE treats _ as "any character": escape it so only real zzt_load_ names match.
const PREFIX_PATTERN = 'zzt\\_load\\_%'
const MAX_USERS = 500

async function create(count: number): Promise<void> {
    if (!Number.isInteger(count) || count < 2 || count > MAX_USERS || count % 2 !== 0) {
        throw new UsageError(`Give an even number of users from 2 to ${MAX_USERS}.`)
    }

    // Step 1: Refuse to mix runs: users left from an earlier run must go first.
    const existing = await countLoadUsers()
    if (existing > 0) {
        throw new UsageError(`${existing} load-test users already exist. Run "remove" first.`)
    }

    // Step 2: One throwaway password for the whole run, from stdin, hashed once
    // (bcrypt takes about 0.25 s per hash; 100 separate hashes would take about 25 s).
    // The same length rule as the demo password; bcrypt ignores bytes after 72.
    if (process.stdin.isTTY) throw new UsageError('Pipe the password in: create <count> < password-file')
    const password = (await Bun.stdin.text()).replace(/\r?\n$/, '')
    if (password.trim().length < 12 || Buffer.byteLength(password) > 72) {
        throw new UsageError('Pipe in a password of at least 12 characters and at most 72 bytes: create <count> < password-file')
    }
    const run = randomBytes(3).toString('hex')
    const passwordHash = await hashPassword(password)
    const usernames = Array.from({ length: count }, (_, i) => `${PREFIX}${run}_${String(i).padStart(3, '0')}`)

    // Step 3: The users and the friendships in one transaction: all of it or nothing.
    // Snap counts a friendship as mutual only when both directions exist.
    await sql.begin(async (tx) => {
        const rows = usernames.map((username) => ({ username, password_hash: passwordHash }))
        const users = await tx<{ id: string; username: string }[]>`
            INSERT INTO users ${tx(rows, 'username', 'password_hash')}
            RETURNING id, username
        `
        const idOf = new Map(users.map((u) => [u.username, u.id]))
        const friendships = []
        for (let i = 0; i < count; i += 2) {
            const a = idOf.get(usernames[i]!)!
            const b = idOf.get(usernames[i + 1]!)!
            friendships.push({ user_id: a, friend_id: b }, { user_id: b, friend_id: a })
        }
        await tx`INSERT INTO friendships ${tx(friendships, 'user_id', 'friend_id')}`
    })

    const pairs = []
    for (let i = 0; i < count; i += 2) pairs.push([usernames[i], usernames[i + 1]])
    console.log(JSON.stringify({ run, pairs }))
    console.error(`✅ ${count} load-test users ready in ${pairs.length} mutual-friend pairs (run ${run})`)
}

async function remove(): Promise<void> {
    // Messages and friendships go with the users (on delete cascade). Snaps don't:
    // the load test never sends one, so a snap here means someone used these accounts.
    const deleted = await sql`DELETE FROM users WHERE username LIKE ${PREFIX_PATTERN} RETURNING id`
    const remaining = await countLoadUsers()
    console.error(`✅ Removed ${deleted.length} load-test users with their messages and friendships; ${remaining} left`)
    if (remaining > 0) process.exitCode = 1
}

async function countLoadUsers(): Promise<number> {
    const [row] = await sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM users WHERE username LIKE ${PREFIX_PATTERN}
    `
    return row?.n ?? 0
}

class UsageError extends Error {}

async function main(): Promise<void> {
    const [command, countArg] = process.argv.slice(2)
    try {
        if (command === 'create') await create(Number(countArg))
        else if (command === 'remove') await remove()
        else throw new UsageError('Usage: bun scripts/load-users.ts create <even count> | remove')
    } catch (err) {
        // SQL errors can include query details. Keep them out of the output.
        const message = err instanceof UsageError
            ? err.message
            : command === 'remove'
                ? 'Could not remove the load-test users. If one of them sent a snap, delete that snap first.'
                : 'Could not create the load-test users. Nothing was saved. Check the database connection and migrations.'
        console.error(`❌ ${message}`)
        process.exitCode = 1
    } finally {
        await sql.close()
    }
}

await main()
