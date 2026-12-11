import { Effect, Layer } from 'effect'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CliError } from '../src/errors'
import { startTelemetry } from '../src/telemetry'
import { destinations, TelemetryDestinations } from '../src/telemetry/destinations'
import { TelemetryIdentity } from '../src/telemetry/identity'
import { TelemetryPreferences } from '../src/telemetry/preferences'
import { TelemetryProviders } from '../src/telemetry/providers'
import { run } from './effect'

const analytics = { identify: vi.fn(), capture: vi.fn(), close: vi.fn() }
const errors = { report: vi.fn(), close: vi.fn() }
const close = vi.fn()
const consent = vi.fn<typeof TelemetryPreferences.Service.consent>()
const createProviders = vi.fn<typeof TelemetryProviders.Service.create>()
const resolveUserId = vi.fn<typeof TelemetryIdentity.Service.resolveUserId>()

let configuredDestinations = {
  posthogApiKey: 'phc_test', posthogHost: 'https://eu.i.posthog.com', sentryDsn: 'https://public@sentry.example.com/1',
}

const telemetryLayer = () => Layer.mergeAll(
  Layer.succeed(TelemetryDestinations, configuredDestinations),
  Layer.succeed(TelemetryPreferences, {
    configPath: Effect.succeed('/config/inalia/config.json'),
    environmentOverride: Effect.succeed(undefined),
    read: () => Effect.succeed(undefined),
    save: () => Effect.succeed(undefined),
    consent,
  }),
  Layer.succeed(TelemetryProviders, { create: createProviders }),
  Layer.succeed(TelemetryIdentity, { resolveUserId }),
)

const runTelemetry = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  run(effect.pipe(Effect.provide(telemetryLayer())) as Effect.Effect<A, E, never>)

beforeEach(() => {
  vi.resetAllMocks()
  configuredDestinations = {
    posthogApiKey: 'phc_test', posthogHost: 'https://eu.i.posthog.com', sentryDsn: 'https://public@sentry.example.com/1',
  }
  consent.mockReturnValue(Effect.succeed({ enabled: true, installationId: '00000000-0000-4000-8000-000000000001' }))
  createProviders.mockReturnValue(Effect.succeed({ analytics, errors, close }))
  resolveUserId.mockReturnValue(Effect.succeed(undefined))
  for (const fn of [analytics.identify, analytics.capture, analytics.close, errors.report, errors.close, close])
    fn.mockReturnValue(Effect.void)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('telemetry lifecycle', () => {
  it('does not ask for consent or load providers when destinations are unconfigured', async () => {
    configuredDestinations = { posthogApiKey: '', posthogHost: '', sentryDsn: '' }
    await runTelemetry(Effect.gen(function* () { yield* (yield* startTelemetry('auth login')).finish('success') }))
    expect(consent).not.toHaveBeenCalled()
    expect(createProviders).not.toHaveBeenCalled()
  })

  it('does not initialize SDKs, discover accounts, capture opt-out, or report errors without consent', async () => {
    consent.mockReturnValue(Effect.succeed({ enabled: false }))
    await runTelemetry(Effect.gen(function* () {
      const telemetry = yield* startTelemetry('talk select')
      yield* telemetry.identify()
      yield* telemetry.finish('failed', new Error('secret'))
    }))
    expect(createProviders).not.toHaveBeenCalled()
    expect(resolveUserId).not.toHaveBeenCalled()
    expect(analytics.capture).not.toHaveBeenCalled()
    expect(errors.report).not.toHaveBeenCalled()
  })

  it.each(['success', 'partial', 'cancelled', 'skipped', 'failed'] as const)('records a single command with outcome %s', async (outcome) => {
    await runTelemetry(Effect.gen(function* () {
      const telemetry = yield* startTelemetry('slidev setup')
      yield* telemetry.stage('dependency_install')
      yield* telemetry.finish(outcome)
      yield* telemetry.finish(outcome)
    }))
    expect(createProviders).toHaveBeenCalledWith(expect.objectContaining({ posthogHost: 'https://eu.i.posthog.com' }), 'cli:00000000-0000-4000-8000-000000000001', 'slidev setup')
    expect(analytics.capture).toHaveBeenCalledTimes(2)
    const [started, finished] = analytics.capture.mock.calls
    expect(started[0]).toBe('cli_command_started')
    expect(finished[0]).toBe('cli_command_finished')
    expect(finished[1]).toMatchObject({ source: 'cli', command: 'slidev setup', outcome, stage: 'dependency_install', duration_ms: expect.any(Number) })
    expect(finished[1].invocation_id).toBe(started[1].invocation_id)
    expect(finished[1].error_category).toBe(outcome === 'partial' ? 'dependency' : undefined)
    expect(close).toHaveBeenCalledOnce()
    expect(errors.report).not.toHaveBeenCalled()
  })

  it.each([
    [new CliError('secret token', 'authentication'), 'authentication', false],
    [new CliError('secret project', 'configuration'), 'configuration', false],
    [Object.assign(new Error('/private/path'), { code: 'ENOENT' }), 'filesystem', false],
    [Object.assign(new Error('private host'), { code: 'ECONNREFUSED' }), 'connection', false],
    [new TypeError('secret token'), 'unexpected', true],
  ])('classifies errors without putting messages into PostHog', async (error, category, reported) => {
    await runTelemetry(Effect.gen(function* () {
      const telemetry = yield* startTelemetry('auth login')
      yield* telemetry.stage('authentication')
      yield* telemetry.finish('failed', error)
    }))
    expect(analytics.capture.mock.calls[1][1].error_category).toBe(category)
    expect(JSON.stringify(analytics.capture.mock.calls)).not.toContain('secret')
    expect(JSON.stringify(analytics.capture.mock.calls)).not.toContain('/private')
    expect(errors.report).toHaveBeenCalledTimes(reported ? 1 : 0)
    if (reported)
      expect(errors.report).toHaveBeenCalledWith(error, 'authentication')
  })

  it('links account identity only while the command is active', async () => {
    resolveUserId.mockReturnValue(Effect.succeed(42))
    const connection = { endpoint: 'https://api.inalia.app', token: 'secret', auth: 'token' as const }
    await runTelemetry(Effect.gen(function* () {
      const telemetry = yield* startTelemetry('talk select')
      yield* telemetry.identify(connection)
      yield* telemetry.finish('success')
      yield* telemetry.identify(connection)
    }))
    expect(resolveUserId).toHaveBeenCalledExactlyOnceWith(connection)
    expect(analytics.identify).toHaveBeenCalledExactlyOnceWith(42)
  })

  it('does not discover accounts when analytics initialization failed or is disabled', async () => {
    createProviders.mockReturnValue(Effect.succeed({ analytics: undefined, errors, close }))
    await runTelemetry(Effect.gen(function* () {
      const telemetry = yield* startTelemetry('talk select')
      yield* telemetry.identify()
      yield* telemetry.finish('failed', new TypeError('secret'))
    }))
    expect(resolveUserId).not.toHaveBeenCalled()
    expect(errors.report).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
  })

  it('does not apply identity discovered after the command finishes', async () => {
    let resolve!: (value: number) => void
    const pending = new Promise<number>((done) => { resolve = done })
    resolveUserId.mockReturnValue(Effect.promise(() => pending))
    const telemetry = await runTelemetry(startTelemetry('auth login'))
    const identifying = run(telemetry.identify())
    await run(telemetry.finish('success'))
    resolve(42)
    await identifying
    expect(analytics.identify).not.toHaveBeenCalled()
  })

  it('ignores a failed identity lookup', async () => {
    await runTelemetry(Effect.gen(function* () {
      const telemetry = yield* startTelemetry('auth login')
      yield* telemetry.identify()
      yield* telemetry.finish('success')
    }))
    expect(analytics.identify).not.toHaveBeenCalled()
  })

  it.each([true, false])('still reports exceptions and closes providers when capture fails (initial=%s)', async (initial) => {
    if (initial)
      analytics.capture.mockReturnValueOnce(Effect.die(new Error('offline')))
    const telemetry = await runTelemetry(startTelemetry('auth login'))
    if (!initial)
      analytics.capture.mockReturnValueOnce(Effect.die(new Error('offline')))
    await run(telemetry.finish('failed', new TypeError('secret')))
    expect(errors.report).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
  })

  it('continues normally when provider initialization or delivery fails', async () => {
    createProviders.mockReturnValueOnce(Effect.die(new Error('offline')))
    await runTelemetry(Effect.gen(function* () { yield* (yield* startTelemetry('auth login')).finish('success') }))
    close.mockReturnValueOnce(Effect.die(new Error('offline')))
    await runTelemetry(Effect.gen(function* () { yield* (yield* startTelemetry('auth login')).finish('success') }))
  })

  it('finishes an interrupted command and closes providers through its scope', async () => {
    await runTelemetry(Effect.scoped(Effect.gen(function* () {
      yield* startTelemetry('auth login')
    })))
    expect(analytics.capture.mock.calls[1][1].outcome).toBe('cancelled')
    expect(close).toHaveBeenCalledOnce()
  })
})

describe('telemetry destinations', () => {
  const bundled = {
    posthogApiKey: 'phc_public',
    posthogHost: 'https://eu.i.posthog.com',
    sentryDsn: 'https://public@sentry.example.com/1',
  }

  it('returns the build-injected destinations directly', () => {
    vi.stubGlobal('__INALIA_TELEMETRY__', bundled)
    expect(destinations()).toBe(bundled)
  })
})
