import { Effect } from 'effect'
import { PostHog } from 'posthog-node'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sanitizeProperties } from '../src/telemetry/events'
import { createAnalytics } from '../src/telemetry/posthog'

const client = vi.hoisted(() => ({ capture: vi.fn(), shutdown: vi.fn(), on: vi.fn() }))
vi.mock('posthog-node', () => ({ PostHog: vi.fn(function () { return client }) }))
const settings = { apiKey: 'phc_test', host: 'https://eu.i.posthog.com' }
const properties = {
  source: 'cli' as const, cli_version: '0.1.3', node_version: '22.12.0',
  platform: process.platform, arch: process.arch, command: 'talk select' as const, invocation_id: 'invocation',
}
const create = () => createAnalytics(settings, 'cli:uuid', new AbortController().signal, 1000)
beforeEach(() => vi.resetAllMocks())
afterEach(() => vi.unstubAllGlobals())

describe('PostHog analytics', () => {
  it('disables automatic collection and retries, bounds queues, and shuts down with the deadline', async () => {
    const analytics = create()
    expect(vi.mocked(PostHog).mock.calls[0][1]).toMatchObject({
      host: settings.host, persistence: 'memory', disableGeoip: true,
      enableExceptionAutocapture: false, enableLocalEvaluation: false, captureTracingHeaders: false,
      requestTimeout: 1000, fetchRetryCount: 0, captureMaxRetries: 0, flushInterval: 0, maxQueueSize: 50,
    })
    await Effect.runPromise(analytics.close())
    expect(client.shutdown).toHaveBeenCalledWith(1000)
  })

  it('drops unknown events and properties, automatic identities, and person profiles', () => {
    create()
    const beforeSend = vi.mocked(PostHog).mock.calls[0][1]!.beforeSend as (event: any) => any
    expect(beforeSend({ event: '$identify', distinctId: 'cli:uuid', properties: { email: 'secret' } })).toBeNull()
    expect(beforeSend({ event: 'cli_command_started', distinctId: 'user:1', properties: {} })).toBeNull()
    const result = beforeSend({
      event: 'cli_command_started', distinctId: 'cli:uuid',
      properties: { source: 'cli', command: 'talk select', $ip: '1.2.3.4', $set: { email: 'secret' }, token: 'secret', cwd: '/private', outcome: 'success' },
    })
    expect(result.properties).toEqual({ source: 'cli', command: 'talk select', $geoip_disable: true, $process_person_profile: false })
  })

  it('links subsequent events without aliasing, profiles, or identity leaking across commands', () => {
    const analytics = create()
    Effect.runSync(analytics.capture('cli_command_started', properties))
    Effect.runSync(analytics.identify(42))
    Effect.runSync(analytics.capture('cli_command_finished', { ...properties, outcome: 'success' }))
    expect(client.capture.mock.calls.map(([event]) => event.distinctId)).toEqual(['cli:uuid', 'user:42'])
    expect(client.capture.mock.calls[1][0].options).toEqual({ process_person_profile: false })
    const beforeSend = vi.mocked(PostHog).mock.calls[0][1]!.beforeSend as (event: any) => any
    expect(beforeSend(client.capture.mock.calls[0][0]).distinctId).toBe('cli:uuid')
    expect(beforeSend(client.capture.mock.calls[1][0]).distinctId).toBe('user:42')
    expect(beforeSend({ event: 'cli_command_finished', distinctId: 'user:99', properties: {} })).toBeNull()
    Effect.runSync(create().capture('cli_command_started', properties))
    expect(client.capture.mock.calls[2][0].distinctId).toBe('cli:uuid')
  })

  it('has a final allowlist for application events', () => {
    expect(sanitizeProperties('unknown', {})).toBeNull()
    expect(sanitizeProperties('cli_command_finished', { command: 'auth login', error_category: 'connection', error: 'secret', nested: {} }))
      .toEqual({ command: 'auth login', error_category: 'connection' })
  })

  it('uses the supplied abort signal and rejects redirects', async () => {
    const abort = new AbortController()
    createAnalytics(settings, 'cli:uuid', abort.signal, 1000)
    const fetcher = vi.fn().mockResolvedValue(new Response('{}'))
    vi.stubGlobal('fetch', fetcher)
    await vi.mocked(PostHog).mock.calls[0][1]!.fetch!(`${settings.host}/batch/`, { method: 'POST', headers: {}, body: '{}' })
    const options = fetcher.mock.calls[0][1]
    expect(options.redirect).toBe('error')
    expect(options.signal.aborted).toBe(false)
    abort.abort()
    expect(options.signal.aborted).toBe(true)
  })

  it('swallows capture failures', () => {
    const analytics = create()
    client.capture.mockImplementationOnce(() => { throw new Error('offline') })
    expect(() => Effect.runSync(analytics.capture('cli_command_started', properties))).not.toThrow()
  })
})
