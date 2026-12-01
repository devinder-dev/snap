import { expect, test } from 'bun:test'
import fastify from 'fastify'
import healthRoutes from './health'

const START = 1_000_000 // a fixed "now" for the fake clock

test('readiness follows Postgres, the broker and the local relay; liveness stays up', async () => {
    const server = fastify()
    let postgres = true
    let rabbitmq = true
    let relay = true
    let probes = 0
    await server.register(healthRoutes, {
        postgres: async () => { probes++; return postgres },
        rabbitmq: () => rabbitmq,
        relay: () => relay,
        draining: () => false,
        startedAt: START,
        maxStartupWaitMs: 10_000,
        now: () => START,
    })
    try {
        expect((await server.inject('/health')).json()).toEqual({ status: 'ok' })
        expect(probes).toBe(0)

        for (const [db, broker, consumer] of [
            [true, true, true], [true, false, false],
            [true, true, false], [false, true, true], [true, true, true],
        ]) {
            postgres = db!
            rabbitmq = broker!
            relay = consumer!
            const ready = postgres && rabbitmq && relay
            const response = await server.inject('/health/ready')
            expect(response.statusCode).toBe(ready ? 200 : 503)
            expect(response.json()).toEqual({
                status: ready ? 'ready' : 'not ready',
                postgres: postgres ? 'up' : 'down',
                rabbitmq: rabbitmq ? 'up' : 'down',
                relay: relay ? 'up' : 'down',
            })
        }
        expect((await server.inject('/health')).statusCode).toBe(200)
        expect(probes).toBe(5)
    } finally {
        await server.close()
    }
})

test('a new copy takes traffic only once it has been fully ready, and then stays in', async () => {
    const server = fastify()
    let rabbitmq = false
    let relay = false
    let clock = START
    await server.register(healthRoutes, {
        postgres: async () => true,
        rabbitmq: () => rabbitmq,
        relay: () => relay,
        draining: () => false,
        startedAt: START,
        maxStartupWaitMs: 10_000,
        now: () => clock,
    })
    try {
        // Just restarted: HTTP answers, RabbitMQ is not connected yet.
        let response = await server.inject('/health/traffic')
        expect(response.statusCode).toBe(503)
        expect(response.json()).toEqual({ status: 'starting' })

        // RabbitMQ connected, but the relay (this copy's queue) is not running yet.
        clock += 200
        rabbitmq = true
        expect((await server.inject('/health/traffic')).statusCode).toBe(503)

        // Fully ready: the gate opens.
        clock += 100
        relay = true
        response = await server.inject('/health/traffic')
        expect(response.statusCode).toBe(200)
        expect(response.json()).toEqual({ status: 'ok' })

        // A later broker outage doesn't take the copy out: /health/ready reports it instead.
        rabbitmq = false
        relay = false
        expect((await server.inject('/health/traffic')).statusCode).toBe(200)
        expect((await server.inject('/health/ready')).statusCode).toBe(503)
    } finally {
        await server.close()
    }
})

test('a copy that never gets ready takes traffic anyway after the wait limit', async () => {
    const server = fastify()
    let clock = START
    await server.register(healthRoutes, {
        postgres: async () => true,
        rabbitmq: () => false, // RabbitMQ is down the whole time
        relay: () => false,
        draining: () => false,
        startedAt: START,
        maxStartupWaitMs: 10_000,
        now: () => clock,
    })
    try {
        clock = START + 9_999
        expect((await server.inject('/health/traffic')).statusCode).toBe(503)

        clock = START + 10_000
        expect((await server.inject('/health/traffic')).statusCode).toBe(200)

        clock = START + 60_000
        expect((await server.inject('/health/traffic')).statusCode).toBe(200)
    } finally {
        await server.close()
    }
})

test('draining takes a copy out while liveness and HTTP stay up; an open gate asks no shared service', async () => {
    const server = fastify()
    let draining = false
    let gateOpen = false
    // Before the gate opens the copy is ready; after that, any check of a shared
    // service fails the test: the probe must then only read the local drain flag.
    const probe = <T>(value: T) => (): T => {
        if (gateOpen) throw new Error('Traffic probe checked a shared service')
        return value
    }
    await server.register(healthRoutes, {
        postgres: async () => probe(true)(),
        rabbitmq: probe(true),
        relay: probe(true),
        draining: () => draining,
        startedAt: START,
        maxStartupWaitMs: 10_000,
        now: () => START,
    })
    server.get('/example', async () => ({ status: 'served' }))
    try {
        expect((await server.inject('/health/traffic')).statusCode).toBe(200)
        gateOpen = true
        expect((await server.inject('/health/traffic')).statusCode).toBe(200)

        draining = true
        const response = await server.inject('/health/traffic')
        expect(response.statusCode).toBe(503)
        expect(response.json()).toEqual({ status: 'draining' })
        expect((await server.inject('/health')).statusCode).toBe(200)
        expect((await server.inject('/example')).statusCode).toBe(200)
    } finally {
        await server.close()
    }
})
