import type { ErrorEvent } from '@sentry/node'
import type { Command, ErrorReporting, Stage } from './types'
import { createTransport, defaultStackParser, NodeClient } from '@sentry/node'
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
    tracesSampleRate: 0,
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
  })
  client.init()
  return {
    report: (error, currentStage) => Effect.sync(() => {
      stage = currentStage
      try {
        client.captureException(error)
      }
      catch {}
    }),
    close: () => Effect.tryPromise(() => client.close(timeout)).pipe(Effect.asVoid, Effect.ignore),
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
    contexts: { runtime: { name: 'node', version: process.versions.node } },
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
