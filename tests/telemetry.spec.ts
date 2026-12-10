import { Effect } from 'effect'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CliError } from '../src/errors'
import { startTelemetry } from '../src/telemetry'
import { destinations } from '../src/telemetry/destinations'
import { resolveAnalyticsUserId } from '../src/telemetry/identity'
import { consent } from '../src/telemetry/preferences'
import { createProviders } from '../src/telemetry/providers'
import { run } from './effect'

const analytics = vi.hoisted(() => ({ identify: vi.fn(), capture: vi.fn(), close: vi.fn() }))
const errors = vi.hoisted(() => ({ report: vi.fn(), close: vi.fn() }))
const close = vi.hoisted(() => vi.fn())
vi.mock('../src/telemetry/identity', () => ({ resolveAnalyticsUserId: vi.fn() }))
vi.mock('../src/telemetry/providers', () => ({ createProviders: vi.fn() }))
vi.mock('../src/telemetry/preferences', () => ({ consent: vi.fn() }))

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('__INALIA_TELEMETRY__', {
    posthogApiKey: 'phc_test', posthogHost: 'https://eu.i.posthog.com', sentryDsn: 'https://public@sentry.example.com/1',
  })
  vi.mocked(consent).mockReturnValue(Effect.succeed({ enabled: true, installationId: '00000000-0000-4000-8000-000000000001' }))
  vi.mocked(createProviders).mockReturnValue(Effect.succeed({ analytics, errors, close }))
  vi.mocked(resolveAnalyticsUserId).mockReturnValue(Effect.succeed(undefined))
  for (const fn of [analytics.identify, analytics.capture, analytics.close, errors.report, errors.close, close])
    fn.mockReturnValue(Effect.void)
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('telemetry lifecycle', () => {
  it('does not ask for consent or load providers when destinations are unconfigured', async () => {
    vi.stubGlobal('__INALIA_TELEMETRY__', { posthogApiKey: '', posthogHost: '', sentryDsn: '' })
    await run(Effect.gen(function* () { yield* (yield* startTelemetry('auth login')).finish('success') }))
    expect(consent).not.toHaveBeenCalled()
    expect(createProviders).not.toHaveBeenCalled()
  })

  it('does not initialize SDKs, discover accounts, capture opt-out, or report errors without consent', async () => {
    vi.mocked(consent).mockReturnValue(Effect.succeed({ enabled: false }))
    await run(Effect.gen(function* () {
      const telemetry = yield* startTelemetry('talk select')
      yield* telemetry.identify()
      yield* telemetry.finish('failed', new Error('secret'))
    }))
    expect(createProviders).not.toHaveBeenCalled()
    expect(resolveAnalyticsUserId).not.toHaveBeenCalled()
    expect(analytics.capture).not.toHaveBeenCalled()
    expect(errors.report).not.toHaveBeenCalled()
  })

  it.each(['success', 'partial', 'cancelled', 'skipped', 'failed'] as const)('records a single command with outcome %s', async (outcome) => {
    await run(Effect.gen(function* () {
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
    await run(Effect.gen(function* () {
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
    vi.mocked(resolveAnalyticsUserId).mockReturnValue(Effect.succeed(42))
    const connection = { endpoint: 'https://api.inalia.app', token: 'secret', auth: 'token' as const }
    await run(Effect.gen(function* () {
      const telemetry = yield* startTelemetry('talk select')
      yield* telemetry.identify(connection)
      yield* telemetry.finish('success')
      yield* telemetry.identify(connection)
    }))
    expect(resolveAnalyticsUserId).toHaveBeenCalledExactlyOnceWith(connection)
    expect(analytics.identify).toHaveBeenCalledExactlyOnceWith(42)
  })

  it('does not discover accounts when analytics initialization failed or is disabled', async () => {
    vi.mocked(createProviders).mockReturnValue(Effect.succeed({ analytics: undefined, errors, close }))
    await run(Effect.gen(function* () {
      const telemetry = yield* startTelemetry('talk select')
      yield* telemetry.identify()
      yield* telemetry.finish('failed', new TypeError('secret'))
    }))
    expect(resolveAnalyticsUserId).not.toHaveBeenCalled()
    expect(errors.report).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
  })

  it('does not apply identity discovered after the command finishes', async () => {
    let resolve!: (value: number) => void
    const pending = new Promise<number>((done) => { resolve = done })
    vi.mocked(resolveAnalyticsUserId).mockReturnValue(Effect.promise(() => pending))
    const telemetry = await run(startTelemetry('auth login'))
    const identifying = run(telemetry.identify())
    await run(telemetry.finish('success'))
    resolve(42)
    await identifying
    expect(analytics.identify).not.toHaveBeenCalled()
  })

  it('ignores a failed identity lookup', async () => {
    await run(Effect.gen(function* () {
      const telemetry = yield* startTelemetry('auth login')
      yield* telemetry.identify()
      yield* telemetry.finish('success')
    }))
    expect(analytics.identify).not.toHaveBeenCalled()
  })

  it.each([true, false])('still reports exceptions and closes providers when capture fails (initial=%s)', async (initial) => {
    if (initial)
      analytics.capture.mockReturnValueOnce(Effect.die(new Error('offline')))
    const telemetry = await run(startTelemetry('auth login'))
    if (!initial)
      analytics.capture.mockReturnValueOnce(Effect.die(new Error('offline')))
    await run(telemetry.finish('failed', new TypeError('secret')))
    expect(errors.report).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
  })

  it('continues normally when provider initialization or delivery fails', async () => {
    vi.mocked(createProviders).mockReturnValueOnce(Effect.die(new Error('offline')))
    await run(Effect.gen(function* () { yield* (yield* startTelemetry('auth login')).finish('success') }))
    close.mockReturnValueOnce(Effect.die(new Error('offline')))
    await run(Effect.gen(function* () { yield* (yield* startTelemetry('auth login')).finish('success') }))
  })

  it('finishes an interrupted command and closes providers through its scope', async () => {
    await run(Effect.scoped(Effect.gen(function* () {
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

  it('returns the build-injected destinations directly and ignores runtime environment overrides', () => {
    vi.stubGlobal('__INALIA_TELEMETRY__', bundled)
    vi.stubEnv('INALIA_POSTHOG_API_KEY', 'other-key')
    vi.stubEnv('INALIA_POSTHOG_HOST', 'https://other.example.com')
    vi.stubEnv('INALIA_SENTRY_DSN', 'https://other@example.com/2')
    vi.stubEnv('INALIA_ENDPOINT', 'http://localhost:8000')
    expect(destinations()).toBe(bundled)
  })
})
