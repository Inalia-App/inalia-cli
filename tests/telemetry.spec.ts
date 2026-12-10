import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { CliError } from '../src/errors'
import { startTelemetry } from '../src/telemetry'
import { consent } from '../src/telemetry/preferences'
import { createProviders } from '../src/telemetry/providers'

const providers = vi.hoisted(() => ({ capture: vi.fn(), report: vi.fn(), close: vi.fn() }))
vi.mock('../src/telemetry/providers', () => ({ createProviders: vi.fn() }))
vi.mock('../src/telemetry/preferences', () => ({ consent: vi.fn() }))

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubEnv('INALIA_POSTHOG_API_KEY', 'phc_test')
  vi.stubEnv('INALIA_POSTHOG_HOST', 'https://eu.i.posthog.com')
  vi.stubEnv('INALIA_SENTRY_DSN', 'https://public@sentry.example.com/1')
  vi.mocked(consent).mockResolvedValue({ enabled: true, installationId: '00000000-0000-4000-8000-000000000001' })
  vi.mocked(createProviders).mockResolvedValue(providers)
  providers.close.mockResolvedValue(undefined)
})
afterEach(() => vi.unstubAllEnvs())

describe('telemetry lifecycle', () => {
  it('does not ask for consent or load providers when destinations are unconfigured', async () => {
    vi.stubEnv('INALIA_POSTHOG_API_KEY', '')
    vi.stubEnv('INALIA_SENTRY_DSN', '')
    const telemetry = await startTelemetry('auth login')
    await telemetry.finish('success')
    expect(consent).not.toHaveBeenCalled()
    expect(createProviders).not.toHaveBeenCalled()
  })

  it('does not initialize SDKs, capture an opt-out event, or report errors without consent', async () => {
    vi.mocked(consent).mockResolvedValue({ enabled: false })
    const telemetry = await startTelemetry('talk select')
    await telemetry.finish('failed', new Error('secret'))
    expect(createProviders).not.toHaveBeenCalled()
    expect(providers.capture).not.toHaveBeenCalled()
    expect(providers.report).not.toHaveBeenCalled()
  })

  it.each(['success', 'partial', 'cancelled', 'skipped', 'failed'] as const)('records a single command with outcome %s', async (outcome) => {
    const telemetry = await startTelemetry('slidev setup')
    telemetry.stage('dependency_install')
    await telemetry.finish(outcome)
    await telemetry.finish(outcome)
    expect(createProviders).toHaveBeenCalledWith(
      expect.objectContaining({ posthogHost: 'https://eu.i.posthog.com' }),
      'cli:00000000-0000-4000-8000-000000000001',
      'slidev setup',
    )
    expect(providers.capture).toHaveBeenCalledTimes(2)
    const [started, finished] = providers.capture.mock.calls
    expect(started[0]).toBe('cli_command_started')
    expect(finished[0]).toBe('cli_command_finished')
    expect(finished[1]).toEqual(expect.objectContaining({
      source: 'cli', command: 'slidev setup', outcome, stage: 'dependency_install', duration_ms: expect.any(Number),
    }))
    expect(finished[1].invocation_id).toBe(started[1].invocation_id)
    expect(finished[1].error_category).toBe(outcome === 'partial' ? 'dependency' : undefined)
    expect(providers.close).toHaveBeenCalledTimes(1)
    expect(providers.report).not.toHaveBeenCalled()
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
    expect(providers.capture.mock.calls[1][1].error_category).toBe(category)
    expect(JSON.stringify(providers.capture.mock.calls)).not.toContain('secret')
    expect(JSON.stringify(providers.capture.mock.calls)).not.toContain('/private')
    expect(providers.report).toHaveBeenCalledTimes(reported ? 1 : 0)
    if (reported)
      expect(providers.report).toHaveBeenCalledWith(error, 'authentication')
  })

  it('continues normally when provider initialization or delivery fails', async () => {
    vi.mocked(createProviders).mockRejectedValueOnce(new Error('offline'))
    await expect((await startTelemetry('auth login')).finish('success')).resolves.toBeUndefined()
    providers.close.mockRejectedValueOnce(new Error('offline'))
    await expect((await startTelemetry('auth login')).finish('success')).resolves.toBeUndefined()
  })
})
