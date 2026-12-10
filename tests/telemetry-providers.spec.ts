import type { ErrorEvent } from '@sentry/node'
import { NodeClient } from '@sentry/node'
import { PostHog } from 'posthog-node'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sanitizeProperties } from '../src/telemetry/events'
import { createProviders } from '../src/telemetry/providers'
import { sanitizeSentryEvent } from '../src/telemetry/sentry'

const posthog = vi.hoisted(() => ({ capture: vi.fn(), shutdown: vi.fn(), on: vi.fn() }))
const sentry = vi.hoisted(() => ({ init: vi.fn(), captureException: vi.fn(), close: vi.fn() }))
vi.mock('posthog-node', () => ({ PostHog: vi.fn(function () { return posthog }) }))
vi.mock('@sentry/node', () => ({
  NodeClient: vi.fn(function () { return sentry }),
  defaultStackParser: vi.fn(),
  createTransport: vi.fn((options, execute) => ({ execute })),
}))

const settings = { posthogApiKey: 'phc_test', posthogHost: 'https://eu.i.posthog.com', sentryDsn: 'https://public@sentry.example.com/1' }

beforeEach(() => {
  vi.clearAllMocks()
  posthog.shutdown.mockResolvedValue(undefined)
  sentry.close.mockResolvedValue(true)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('telemetry providers', () => {
  it('uses direct ingestion, disables automatic collection and retries, and bounds queues', async () => {
    const providers = await createProviders(settings, 'cli:uuid', 'auth login')
    const posthogOptions = vi.mocked(PostHog).mock.calls[0][1]!
    expect(posthogOptions).toMatchObject({
      host: 'https://eu.i.posthog.com', persistence: 'memory', disableGeoip: true,
      enableExceptionAutocapture: false, enableLocalEvaluation: false, captureTracingHeaders: false,
      requestTimeout: 1000, fetchRetryCount: 0, captureMaxRetries: 0, flushInterval: 0, maxQueueSize: 50,
    })
    const sentryOptions = vi.mocked(NodeClient).mock.calls[0][0]
    expect(sentryOptions).toMatchObject({
      dsn: settings.sentryDsn, integrations: [], includeServerName: false, includeLocalVariables: false,
      sendClientReports: false, enableOpenTelemetrySetup: false, enableRuntimeChannelInjection: false,
      tracesSampleRate: 0, tracePropagationTargets: [], maxBreadcrumbs: 0,
      dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], frameContextLines: 0, stackFrameVariables: false },
    })
    await providers.close()
    expect(posthog.shutdown).toHaveBeenCalledWith(1000)
    expect(sentry.close).toHaveBeenCalledWith(1000)
  })

  it('drops unknown events and properties, automatic identities, and person profiles', async () => {
    const providers = await createProviders(settings, 'cli:uuid', 'talk select')
    const options = vi.mocked(PostHog).mock.calls[0][1]!
    const beforeSend = options.beforeSend as (event: any) => any
    expect(beforeSend({ event: '$identify', distinctId: 'cli:uuid', properties: { email: 'secret' } })).toBeNull()
    expect(beforeSend({ event: 'cli_command_started', distinctId: 'user:1', properties: {} })).toBeNull()
    const result = beforeSend({
      event: 'cli_command_started', distinctId: 'cli:uuid',
      properties: { source: 'cli', command: 'talk select', $ip: '1.2.3.4', $set: { email: 'secret' }, token: 'secret', cwd: '/private', outcome: 'success' },
    })
    expect(result.properties).toEqual({ source: 'cli', command: 'talk select', $geoip_disable: true, $process_person_profile: false })
    await providers.close()
  })

  it('has a final allowlist for application events', () => {
    expect(sanitizeProperties('unknown', {})).toBeNull()
    expect(sanitizeProperties('cli_command_finished', { command: 'auth login', error_category: 'connection', error: 'secret', nested: {} }))
      .toEqual({ command: 'auth login', error_category: 'connection' })
  })

  it('aborts requests and returns within the shared deadline even if SDK shutdown stalls', async () => {
    vi.useFakeTimers()
    posthog.shutdown.mockReturnValue(new Promise(() => {}))
    sentry.close.mockReturnValue(new Promise(() => {}))
    const providers = await createProviders(settings, 'cli:uuid', 'auth login')
    const fetcher = vi.fn().mockResolvedValue(new Response('{}'))
    vi.stubGlobal('fetch', fetcher)
    const fetch = vi.mocked(PostHog).mock.calls[0][1]!.fetch!
    await fetch('https://eu.i.posthog.com/batch/', { method: 'POST', headers: {}, body: '{}' })
    const signal = fetcher.mock.calls[0][1].signal as AbortSignal
    expect(signal.aborted).toBe(false)
    const closed = providers.close()
    await vi.advanceTimersByTimeAsync(1000)
    await expect(closed).resolves.toBeUndefined()
    expect(signal.aborted).toBe(true)
    expect(fetcher.mock.calls[0][1].redirect).toBe('error')
  })

  it('survives constructor and delivery failures independently', async () => {
    vi.mocked(PostHog).mockImplementationOnce(function () { throw new Error('offline') })
    const providers = await createProviders(settings, 'cli:uuid', 'auth login')
    expect(sentry.init).toHaveBeenCalled()
    sentry.captureException.mockImplementationOnce(() => { throw new Error('offline') })
    expect(() => providers.report(new Error('private'), 'authentication')).not.toThrow()
    await expect(providers.close()).resolves.toBeUndefined()
  })
})

describe('Sentry payload privacy', () => {
  it('removes messages, user data, URLs, source context, and paths outside the CLI bundle', () => {
    const file = new URL('../src/telemetry/index.mjs', import.meta.url).href
    const event: ErrorEvent = {
      type: undefined,
      event_id: 'event', timestamp: 123,
      message: 'Bearer secret', user: { email: 'secret@example.com' }, server_name: 'private-host',
      request: { url: 'https://private/?token=secret', headers: { Authorization: 'secret' } },
      breadcrumbs: [{ message: 'secret', data: { token: 'secret' } }],
      extra: { cwd: '/private', token: 'secret' }, contexts: { private: { value: 'secret' } },
      tags: { secret: 'secret' },
      exception: { values: [{ type: 'SecretError', value: 'secret', stacktrace: { frames: [
        { filename: file, lineno: 5, colno: 2, function: 'secret', vars: { token: 'secret' }, context_line: 'secret' },
        { filename: '/home/private/deck/slides.md', lineno: 1 },
        { filename: 'https://private/secret.js', lineno: 1 },
        { filename: 'node:internal/process/task_queues', lineno: 10 },
      ] } }] },
      debug_meta: { images: [{ type: 'sourcemap', code_file: file, debug_id: 'debug-id' }] },
    }
    const result = sanitizeSentryEvent(event, 'auth login', 'authentication')
    expect(JSON.stringify(result)).not.toContain('secret')
    expect(JSON.stringify(result)).not.toContain('/home/')
    expect(JSON.stringify(result)).not.toContain('/private')
    expect(result.exception?.values?.[0]?.stacktrace?.frames).toEqual([
      { filename: 'app:///dist/index.mjs', lineno: 5, colno: 2 },
      { filename: 'node:internal/process/task_queues', lineno: 10 },
    ])
    expect(result.tags).toEqual({ source: 'cli', command: 'auth login', stage: 'authentication', platform: process.platform, arch: process.arch })
    expect(result.debug_meta?.images?.[0]?.code_file).toBe('app:///dist/index.mjs')
  })
})
