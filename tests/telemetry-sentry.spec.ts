import type { ErrorEvent } from '@sentry/node'
import { Effect } from 'effect'
import { createTransport, NodeClient } from '@sentry/node'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createErrorReporting, sanitizeSentryEvent } from '../src/telemetry/sentry'

const client = vi.hoisted(() => ({ init: vi.fn(), captureException: vi.fn(), close: vi.fn() }))
vi.mock('@sentry/node', async (importOriginal) => ({
  ...await importOriginal<typeof import('@sentry/node')>(),
  startInactiveSpan: vi.fn(() => ({
    spanContext: () => ({ traceId: '1234567890abcdef1234567890abcdef', spanId: '1234567890abcdef' }),
    setStatus: vi.fn(), end: vi.fn(),
  })),
  NodeClient: vi.fn(function () { return client }),
  defaultStackParser: vi.fn(),
  createTransport: vi.fn((options, execute) => ({ execute })),
}))
const dsn = 'https://public@sentry.example.com/1'
beforeEach(() => vi.resetAllMocks())
afterEach(() => vi.unstubAllGlobals())

describe('Sentry error reporting', () => {
  it('disables automatic collection and shuts down with the deadline', async () => {
    const errors = createErrorReporting(dsn, 'auth login', new AbortController().signal, 1000)
    expect(vi.mocked(NodeClient).mock.calls[0][0]).toMatchObject({
      dsn, integrations: [], includeServerName: false, includeLocalVariables: false,
      sendClientReports: false, enableOpenTelemetrySetup: false, enableRuntimeChannelInjection: false,
      tracesSampleRate: 0.1, tracePropagationTargets: [], maxBreadcrumbs: 0,
      dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], frameContextLines: 0, stackFrameVariables: false },
    })
    expect(client.init).toHaveBeenCalledOnce()
    await Effect.runPromise(errors.close())
    expect(client.close).toHaveBeenCalledWith(1000)
  })

  it('reports the current stage and swallows capture failures', () => {
    const errors = createErrorReporting(dsn, 'auth login', new AbortController().signal, 1000)
    const error = new Error('private')
    client.captureException.mockImplementationOnce(() => { throw new Error('offline') })
    expect(() => Effect.runSync(errors.report(error, 'authentication'))).not.toThrow()
    expect(client.captureException).toHaveBeenCalledWith(error, undefined, expect.anything())
    const beforeSend = vi.mocked(NodeClient).mock.calls[0][0].beforeSend!
    expect(beforeSend({} as ErrorEvent, {})).toMatchObject({ tags: { command: 'auth login', stage: 'authentication' } })
  })

  it('uses the supplied abort signal and rejects redirects in its transport', async () => {
    const abort = new AbortController()
    createErrorReporting(dsn, 'auth login', abort.signal, 1000)
    const options = vi.mocked(NodeClient).mock.calls[0][0]
    options.transport!({ url: 'https://sentry.example.com/api/1/envelope/', recordDroppedEvent: vi.fn() })
    const execute = vi.mocked(createTransport).mock.calls[0][1]
    const fetcher = vi.fn().mockResolvedValue(new Response('{}'))
    vi.stubGlobal('fetch', fetcher)
    await execute({ body: '{}' })
    const request = fetcher.mock.calls[0][1]
    expect(request.redirect).toBe('error')
    expect(request.signal.aborted).toBe(false)
    abort.abort()
    expect(request.signal.aborted).toBe(true)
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

  it.each(['providers-Abc_123.mjs', 'posthog-Abc_123.mjs', 'sentry-Abc_123.mjs'])('preserves known telemetry bundle frames: %s', (name) => {
    const file = new URL(`../src/telemetry/${name}`, import.meta.url).href
    const result = sanitizeSentryEvent({
      exception: { values: [{ stacktrace: { frames: [{ filename: file, lineno: 1 }] } }] },
      debug_meta: { images: [{ type: 'sourcemap', code_file: file, debug_id: 'debug-id' }] },
    } as ErrorEvent, 'auth login', 'command')
    expect(result.exception?.values?.[0]?.stacktrace?.frames).toEqual([{ filename: `app:///dist/${name}`, lineno: 1, colno: undefined }])
    expect(result.debug_meta?.images?.[0]?.code_file).toBe(`app:///dist/${name}`)
  })
})
