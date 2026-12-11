import { Effect, Layer } from 'effect'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Http } from '../src/services'
import { startTelemetry } from '../src/telemetry'
import { TelemetryDestinations } from '../src/telemetry/destinations'
import { TelemetryIdentity } from '../src/telemetry/identity'
import { TelemetryPreferences } from '../src/telemetry/preferences'
import { createProviders, TelemetryFactoriesLive, TelemetryProviders } from '../src/telemetry/providers'
import { RequestTracing } from '../src/telemetry/tracing'
import { run } from './effect'

const layer = (enabled: boolean, sentryDsn = 'https://public@sentry.example.com/1') => Layer.mergeAll(
  Layer.succeed(TelemetryDestinations, { posthogApiKey: '', posthogHost: '', sentryDsn }),
  Layer.succeed(TelemetryPreferences, {
    configPath: Effect.succeed('/config/inalia/config.json'),
    environmentOverride: Effect.succeed(undefined),
    read: () => Effect.succeed(undefined),
    save: () => Effect.succeed(undefined),
    consent: () => Effect.succeed({ enabled, installationId: '00000000-0000-4000-8000-000000000001' }),
  }),
  Layer.succeed(TelemetryProviders, {
    create: (settings, id, command) => createProviders(settings, id, command).pipe(Effect.provide(TelemetryFactoriesLive)),
  }),
  Layer.succeed(TelemetryIdentity, { resolveUserId: () => Effect.succeed(undefined) }),
)

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('CLI distributed tracing', () => {
  it.each([true, false])('links API requests and sanitized errors when sampled=%s', async (sampled) => {
    vi.spyOn(Math, 'random').mockReturnValue(sampled ? 0 : 0.99)
    const requests: { url: string, headers: Headers, body: string }[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit) => {
      requests.push({ url, headers: new Headers(options.headers), body: String(options.body ?? '') })
      return new Response('{}', { status: url.startsWith('https://api.inalia.app/') ? 500 : 200 })
    }))
    await run(Effect.gen(function* () {
      const telemetry = yield* startTelemetry('talk select')
      const http = yield* Http
      yield* http.request('https://api.inalia.app/api/speaker/talks?secret=value', {
        headers: { Authorization: 'Bearer private-token' },
      })
      yield* telemetry.finish('failed', new TypeError('private-token /home/private/deck'))
      yield* http.request('https://api.inalia.app/api/me')
    }).pipe(Effect.provide(layer(true))))

    const api = requests.filter(request => request.url.startsWith('https://api.inalia.app/'))
    const trace = api[0].headers.get('sentry-trace')!
    expect(trace).toMatch(new RegExp(`^[a-f0-9]{32}-[a-f0-9]{16}-${sampled ? 1 : 0}$`))
    const [traceId, requestSpanId] = trace.split('-')
    expect(api[0].headers.get('baggage')).toContain(`sentry-trace_id=${traceId}`)
    expect(api[0].headers.get('authorization')).toBe('Bearer private-token')
    expect(api[1].headers.has('sentry-trace')).toBe(false)

    const envelopes = requests.filter(request => request.url.includes('sentry.example.com'))
    const events = envelopes.map(request => JSON.parse(request.body.split('\n')[2]))
    const transaction = events.find(event => event.type === 'transaction')
    const error = events.find(event => event.exception)
    expect(error).toBeDefined()
    expect(error.contexts.trace.trace_id).toBe(traceId)
    if (sampled) {
      expect(transaction).toBeDefined()
      expect(transaction.contexts.trace).toMatchObject({ trace_id: traceId, span_id: error.contexts.trace.span_id, status: 'internal_error' })
      expect(transaction.spans).toHaveLength(1)
      expect(transaction.spans[0]).toMatchObject({ trace_id: traceId, span_id: requestSpanId, parent_span_id: transaction.contexts.trace.span_id, status: 'internal_error' })
    }
    else {
      expect(transaction).toBeUndefined()
    }
    const serialized = JSON.stringify(envelopes.map(request => request.body))
    for (const secret of ['private-token', '/home/', 'secret=value', 'Authorization', 'installationId'])
      expect(serialized).not.toContain(secret)
  })

  it.each([false, true])('does not propagate when consent is %s and Sentry is unavailable', async (enabled) => {
    const fetcher = vi.fn(async (_url: string, _options: RequestInit) => new Response('{}'))
    vi.stubGlobal('fetch', fetcher)
    await run(Effect.gen(function* () {
      const telemetry = yield* startTelemetry('auth login')
      const http = yield* Http
      yield* http.request('https://api.inalia.app/api/me')
      yield* telemetry.finish('success')
    }).pipe(Effect.provide(layer(enabled, enabled ? '' : 'https://public@sentry.example.com/1'))))
    expect(fetcher).toHaveBeenCalledOnce()
    expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).has('sentry-trace')).toBe(false)
  })

  it('restricts propagation to the exact official HTTPS origin and unregisters safely', async () => {
    await run(Effect.gen(function* () {
      const tracing = yield* RequestTracing
      const trace = vi.fn(() => ({ headers: { 'sentry-trace': 'trace' }, end: vi.fn() }))
      const unregister = tracing.register(trace)
      for (const url of ['https://api.inalia.app.evil.test/api/me', 'http://api.inalia.app/api/me', 'https://api.inalia.app:444/api/me', 'https://secret@api.inalia.app/api/me', 'https://self-hosted.example/api/me', 'not a URL'])
        expect(tracing.start(url, 'GET')).toBeUndefined()
      expect(trace).not.toHaveBeenCalled()
      expect(tracing.start('https://api.inalia.app/api/me', 'GET')).toBeDefined()
      unregister()
      expect(tracing.start('https://api.inalia.app/api/me', 'GET')).toBeUndefined()
    }))
  })
})
