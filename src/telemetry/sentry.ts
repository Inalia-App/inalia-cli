import type { ErrorEvent } from '@sentry/node'
import type { Command, Stage } from './events'
import { dirname, relative } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import packageJSON from '../../package.json' with { type: 'json' }

const directory = dirname(fileURLToPath(import.meta.url))

function safeFilename(filename: string | undefined): string | undefined {
  if (!filename)
    return undefined
  if (/^node:[a-zA-Z0-9_./-]+$/.test(filename))
    return filename
  try {
    const path = filename.startsWith('file:') ? fileURLToPath(filename) : filename
    const name = relative(directory, path)
    if (/^(?:index|providers-[a-zA-Z0-9_-]+)\.mjs$/.test(name))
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
