import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CliError } from '../src/errors'
import { startTelemetry } from '../src/telemetry'
import { resolveAnalyticsUserId } from '../src/telemetry/identity'
import { consent } from '../src/telemetry/preferences'
import { createProviders } from '../src/telemetry/providers'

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
  vi.mocked(consent).mockResolvedValue({ enabled: true, installationId: '00000000-0000-4000-8000-000000000001' })
  vi.mocked(createProviders).mockResolvedValue({ analytics, errors, close })
  close.mockResolvedValue(undefined)
})
afterEach(() => vi.unstubAllGlobals())

describe('telemetry lifecycle', () => {
  it('does not ask for consent or load providers when destinations are unconfigured', async () => {
    vi.stubGlobal('__INALIA_TELEMETRY__', { posthogApiKey: '', posthogHost: '', sentryDsn: '' })
    await (await startTelemetry('auth login')).finish('success')
    expect(consent).not.toHaveBeenCalled()
    expect(createProviders).not.toHaveBeenCalled()
  })

  it('does not initialize SDKs, discover accounts, capture an opt-out event, or report errors without consent', async () => {
    vi.mocked(consent).mockResolvedValue({ enabled: false })
    const telemetry = await startTelemetry('talk select')
    await telemetry.identify()
    await telemetry.finish('failed', new Error('secret'))
    expect(createProviders).not.toHaveBeenCalled()
    expect(resolveAnalyticsUserId).not.toHaveBeenCalled()
    expect(analytics.capture).not.toHaveBeenCalled()
    expect(errors.report).not.toHaveBeenCalled()
  })

  it.each(['success', 'partial', 'cancelled', 'skipped', 'failed'] as const)('records a single command with outcome %s', async (outcome) => {
    const telemetry = await startTelemetry('slidev setup')
    telemetry.stage('dependency_install')
    await telemetry.finish(outcome)
    await telemetry.finish(outcome)
    expect(createProviders).toHaveBeenCalledWith(
      expect.objectContaining({ posthogHost: 'https://eu.i.posthog.com' }),
      'cli:00000000-0000-4000-8000-000000000001', 'slidev setup',
    )
    expect(analytics.capture).toHaveBeenCalledTimes(2)
    const [started, finished] = analytics.capture.mock.calls
    expect(started[0]).toBe('cli_command_started')
    expect(finished[0]).toBe('cli_command_finished')
    expect(finished[1]).toEqual(expect.objectContaining({
      source: 'cli', command: 'slidev setup', outcome, stage: 'dependency_install', duration_ms: expect.any(Number),
    }))
    expect(finished[1].invocation_id).toBe(started[1].invocation_id)
    expect(finished[1].error_category).toBe(outcome === 'partial' ? 'dependency' : undefined)
    expect(close).toHaveBeenCalledTimes(1)
    expect(errors.report).not.toHaveBeenCalled()
  })

  it.each([
    [new CliError('secret token', 'authentication'), 'authentication', false],
    [new CliError('secret project', 'configuration'), 'configuration', false],
    [Object.assign(new Error('/private/path'), { code: 'ENOENT' }), 'filesystem', false],
    [Object.assign(new Error('private host'), { code: 'ECONNREFUSED' }), 'connection', false],
    [new TypeError('secret token'), 'unexpected', true],
  ])('classifies errors without putting messages into PostHog', async (error, category, reported) => {
    const telemetry = await startTelemetry('auth login')
    telemetry.stage('authentication')
    await telemetry.finish('failed', error)
    expect(analytics.capture.mock.calls[1][1].error_category).toBe(category)
    expect(JSON.stringify(analytics.capture.mock.calls)).not.toContain('secret')
    expect(JSON.stringify(analytics.capture.mock.calls)).not.toContain('/private')
    expect(errors.report).toHaveBeenCalledTimes(reported ? 1 : 0)
    if (reported)
      expect(errors.report).toHaveBeenCalledWith(error, 'authentication')
  })

  it('links account identity only while the command is active', async () => {
    vi.mocked(resolveAnalyticsUserId).mockResolvedValue(42)
    const connection = { endpoint: 'https://api.inalia.app', token: 'secret', auth: 'token' as const }
    const telemetry = await startTelemetry('talk select')
    await telemetry.identify(connection)
    expect(resolveAnalyticsUserId).toHaveBeenCalledExactlyOnceWith(connection)
    expect(analytics.identify).toHaveBeenCalledExactlyOnceWith(42)
    await telemetry.finish('success')
    await telemetry.identify(connection)
    expect(resolveAnalyticsUserId).toHaveBeenCalledTimes(1)
  })

  it('does not discover accounts when analytics initialization failed or is disabled', async () => {
    vi.mocked(createProviders).mockResolvedValue({ analytics: undefined, errors, close })
    const telemetry = await startTelemetry('talk select')
    await telemetry.identify()
    await telemetry.finish('failed', new TypeError('secret'))
    expect(resolveAnalyticsUserId).not.toHaveBeenCalled()
    expect(errors.report).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
  })

  it('does not apply identity discovered after the command finishes', async () => {
    let resolve!: (value: number) => void
    vi.mocked(resolveAnalyticsUserId).mockReturnValue(new Promise<number>((done) => { resolve = done }))
    const telemetry = await startTelemetry('auth login')
    const pending = telemetry.identify()
    await telemetry.finish('success')
    resolve(42)
    await pending
    expect(analytics.identify).not.toHaveBeenCalled()
  })

  it('ignores a failed identity lookup', async () => {
    vi.mocked(resolveAnalyticsUserId).mockResolvedValue(undefined)
    const telemetry = await startTelemetry('auth login')
    await telemetry.identify()
    expect(analytics.identify).not.toHaveBeenCalled()
    await telemetry.finish('success')
  })

  it('still reports exceptions and closes providers when analytics capture fails', async () => {
    const telemetry = await startTelemetry('auth login')
    analytics.capture.mockImplementationOnce(() => { throw new Error('offline') })
    await telemetry.finish('failed', new TypeError('secret'))
    expect(errors.report).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
  })

  it('still reports exceptions when the initial analytics capture fails', async () => {
    analytics.capture.mockImplementationOnce(() => { throw new Error('offline') })
    const telemetry = await startTelemetry('auth login')
    await telemetry.finish('failed', new TypeError('secret'))
    expect(errors.report).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
  })

  it('continues normally when provider initialization or delivery fails', async () => {
    vi.mocked(createProviders).mockRejectedValueOnce(new Error('offline'))
    await expect((await startTelemetry('auth login')).finish('success')).resolves.toBeUndefined()
    close.mockRejectedValueOnce(new Error('offline'))
    await expect((await startTelemetry('auth login')).finish('success')).resolves.toBeUndefined()
  })
})
