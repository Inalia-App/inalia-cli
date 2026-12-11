import type { ErrorEvent } from '@sentry/node'
import type { Command, ErrorReporting, Stage } from './types'
import { createTransport, defaultStackParser, NodeClient, Scope, spanToBaggageHeader, spanToTraceHeader, startInactiveSpan, withScope } from '@sentry/node'
import { dirname, relative } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { Effect } from 'effect'
import packageJSON from '../../package.json' with { type: 'json' }

const directory = dirname(fileURLToPath(import.meta.url))

export function createErrorReporting(dsn: string, command: Command, signal: AbortSignal, timeout: number): ErrorReporting {
  let stage: Stage = 'command'
  const client = new NodeClient({
    dsn,
    release: `inalia@${packageJSON.version}`,
    environment: 'production',
    integrations: [],
    stackParser: defaultStackParser,
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      genAI: { inputs: false, outputs: false },
      mcp: { inputs: false, outputs: false },
      graphQL: { document: false, variables: false },
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
      frameContextLines: 0,
    },
    includeServerName: false,
    includeLocalVariables: false,
    beforeSendLog: () => null,
    maxBreadcrumbs: 0,
    tracePropagationTargets: [],
    sendClientReports: false,
    enableOpenTelemetrySetup: false,
    enableRuntimeChannelInjection: false,
    tracesSampleRate: 0.1,
    // Streaming bypasses the transaction privacy allowlist below.
    traceLifecycle: 'static',
    transport: options => createTransport(options, async (request) => {
      const response = await fetch(options.url, {
        method: 'POST',
        headers: options.headers,
        body: typeof request.body === 'string' ? request.body : new Uint8Array(request.body).buffer,
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
      })
      await response.body?.cancel()
      return {
        statusCode: response.status,
        headers: {
          'retry-after': response.headers.get('retry-after'),
          'x-sentry-rate-limits': response.headers.get('x-sentry-rate-limits'),
        },
      }
    }),
    beforeSend: event => sanitizeSentryEvent(event, command, stage),
    beforeSendTransaction: event => ({
      type: 'transaction',
      event_id: event.event_id,
      timestamp: event.timestamp,
      start_timestamp: event.start_timestamp,
      transaction: command,
      release: `inalia@${packageJSON.version}`,
      environment: 'production',
      platform: 'node',
      contexts: { trace: safeTrace(event.contexts?.trace) },
      spans: event.spans?.map(span => ({
        trace_id: span.trace_id, span_id: span.span_id, parent_span_id: span.parent_span_id,
        start_timestamp: span.start_timestamp, timestamp: span.timestamp,
        op: 'http.client', description: 'Inalia API request', status: span.status, data: {},
      })),
      tags: { source: 'cli', command },
    }),
  })
  client.init()
  const scope = new Scope()
  scope.setClient(client)
  const root = startInactiveSpan({ name: command, op: 'cli.command', scope, parentSpan: null })
  const rootContext = root.spanContext()
  scope.setContext('trace', { trace_id: rootContext.traceId, span_id: rootContext.spanId, op: 'cli.command' })
  return {
    traceRequest: () => {
      const span = startInactiveSpan({ name: 'Inalia API request', op: 'http.client', scope, parentSpan: root })
      const baggage = withScope(scope, () => spanToBaggageHeader(span))
      return {
        headers: { 'sentry-trace': spanToTraceHeader(span), ...(baggage ? { baggage } : {}) },
        end: (status) => {
          span.setStatus(status === undefined || status >= 400
            ? { code: 2, message: status === undefined ? 'unavailable' : status >= 500 ? 'internal_error' : 'invalid_argument' }
            : { code: 1 })
          if (status === undefined || status >= 500)
            root.setStatus({ code: 2, message: 'internal_error' })
          span.end()
        },
      }
    },
    report: (error, currentStage) => Effect.try(() => {
      stage = currentStage
      root.setStatus({ code: 2, message: 'internal_error' })
      client.captureException(error, undefined, scope)
    }).pipe(Effect.ignore),
    close: () => Effect.tryPromise(() => {
      root.end()
      return client.close(timeout)
    }).pipe(Effect.asVoid, Effect.ignore),
  }
}

function safeTrace(trace: Record<string, unknown> | undefined) {
  if (!trace || typeof trace.trace_id !== 'string' || !/^[a-f0-9]{32}$/.test(trace.trace_id)
    || typeof trace.span_id !== 'string' || !/^[a-f0-9]{16}$/.test(trace.span_id))
    return undefined
  return {
    trace_id: trace.trace_id, span_id: trace.span_id, op: 'cli.command',
    ...(['ok', 'internal_error', 'unavailable'].includes(String(trace.status)) ? { status: String(trace.status) } : {}),
  }
}

function safeFilename(filename: string | undefined): string | undefined {
  if (!filename)
    return undefined
  if (/^node:[a-zA-Z0-9_./-]+$/.test(filename))
    return filename
  try {
    const path = filename.startsWith('file:') ? fileURLToPath(filename) : filename
    const name = relative(directory, path)
    if (/^(?:index|(?:providers|posthog|sentry)-[a-zA-Z0-9_-]+)\.mjs$/.test(name))
      return `app:///dist/${name}`
  }
  catch {}
  return undefined
}

export function sanitizeSentryEvent(event: ErrorEvent, command: Command, stage: Stage): ErrorEvent {
  return {
    type: undefined,
    event_id: event.event_id,
    timestamp: event.timestamp,
    platform: 'node',
    level: 'error',
    release: `inalia@${packageJSON.version}`,
    environment: 'production',
    tags: { source: 'cli', command, stage, platform: process.platform, arch: process.arch },
    contexts: { runtime: { name: 'node', version: process.versions.node }, trace: safeTrace(event.contexts?.trace) },
    exception: {
      values: [{
        type: ['Error', 'TypeError', 'ReferenceError', 'RangeError', 'SyntaxError'].includes(event.exception?.values?.[0]?.type || '')
          ? event.exception!.values![0].type
          : 'UnexpectedCliError',
        value: 'Unexpected CLI failure',
        stacktrace: {
          frames: (event.exception?.values?.[0]?.stacktrace?.frames || []).flatMap((frame) => {
            const filename = safeFilename(frame.filename)
            return filename ? [{ filename, lineno: frame.lineno, colno: frame.colno }] : []
          }),
        },
      }],
    },
    debug_meta: {
      images: (event.debug_meta?.images || []).flatMap((image) => {
        const filename = safeFilename(image.code_file)
        return filename && image.debug_id
          ? [{ type: 'sourcemap', code_file: filename, debug_id: image.debug_id }]
          : []
      }),
    },
  }
}
