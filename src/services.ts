import type { Stats } from 'node:fs'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { dirname } from 'node:path'
import process from 'node:process'
import * as p from '@clack/prompts'
import { Context, Effect, Exit, Layer } from 'effect'
import { addDependency } from 'nypm'
import { CliError } from './errors'
import { RequestTracing, RequestTracingLive } from './telemetry/tracing'

// Native APIs and third-party SDKs stop here; application code composes Effects.
export class Env extends Context.Service<Env, {
  get: (name: string) => string | undefined
  isTTY: () => boolean
}>()('inalia/Env') {}

export const EnvLive = Layer.succeed(Env, {
  get: name => process.env[name],
  isTTY: () => Boolean(process.stdin.isTTY && process.stdout.isTTY),
})

const fileOperation = <A>(action: () => Promise<A>) => Effect.tryPromise({
  try: action,
  catch: cause => new CliError(cause instanceof Error ? cause.message : 'Filesystem operation failed.', 'filesystem', cause),
})

export class Files extends Context.Service<Files, {
  read: (path: string) => Effect.Effect<string, CliError>
  write: (path: string, content: string, options?: { mode?: number, flag?: string }) => Effect.Effect<void, CliError>
  access: (path: string) => Effect.Effect<void, CliError>
  mkdir: (path: string, options?: { recursive?: boolean, mode?: number }) => Effect.Effect<void, CliError>
  chmod: (path: string, mode: number) => Effect.Effect<void, CliError>
  rename: (from: string, to: string) => Effect.Effect<void, CliError>
  remove: (path: string, recursive?: boolean) => Effect.Effect<void, CliError>
  stat: (path: string) => Effect.Effect<Stats, CliError>
}>()('inalia/Files') {}

export const FilesLive = Layer.succeed(Files, {
  read: path => fileOperation(() => fs.readFile(path, 'utf8')),
  // Mutations finish before interruption is observed so a lock or temporary file
  // cannot appear after its scope has already run its finalizer.
  write: (path, content, options) => Effect.uninterruptible(fileOperation(() => fs.writeFile(path, content, { encoding: 'utf8', ...options }))),
  access: path => fileOperation(() => fs.access(path)),
  mkdir: (path, options) => Effect.uninterruptible(fileOperation(() => fs.mkdir(path, options)).pipe(Effect.asVoid)),
  chmod: (path, mode) => Effect.uninterruptible(fileOperation(() => fs.chmod(path, mode))),
  rename: (from, to) => Effect.uninterruptible(fileOperation(() => fs.rename(from, to))),
  remove: (path, recursive = false) => Effect.uninterruptible(fileOperation(() => fs.rm(path, { force: true, recursive }))),
  stat: path => fileOperation(() => fs.stat(path)),
})

export interface HttpResponse {
  readonly ok: boolean
  readonly status: number
  readonly data: unknown
}

export class Http extends Context.Service<Http, {
  request: (url: string, options?: RequestInit & { timeout?: number, json?: boolean }) => Effect.Effect<HttpResponse, CliError>
}>()('inalia/Http') {}

export const HttpLive = Layer.effect(Http, Effect.gen(function* () {
  const tracing = yield* RequestTracing
  return {
    request: (url, { timeout = 15000, json = true, ...options } = {}) => Effect.tryPromise({
      try: async (signal) => {
        const trace = tracing.start(url, options.method || 'GET')
        let status: number | undefined
        try {
          const headers = new Headers(options.headers)
          if (!headers.has('Accept'))
            headers.set('Accept', 'application/json')
          for (const [key, value] of Object.entries(trace?.headers ?? {}))
            headers.set(key, value)
          const response = await fetch(url, {
            ...options,
            headers,
            redirect: 'error',
            signal: AbortSignal.any([signal, AbortSignal.timeout(timeout), ...(options.signal ? [options.signal] : [])]),
          })
          status = response.status
          try {
            return { ok: response.ok, status: response.status, data: response.ok && json ? await response.json() as unknown : undefined }
          }
          finally {
            await response.body?.cancel().catch(() => {})
          }
        }
        finally {
          try { trace?.end(status) }
          catch {} // Optional tracing must not change the result of an API request.
        }
      },
      catch: cause => new CliError('Could not reach Inalia. Check your connection and server configuration.', 'connection', cause),
    }),
  } satisfies typeof Http.Service
}))

export class Terminal extends Context.Service<Terminal, {
  info: (message: string) => Effect.Effect<void>
  success: (message: string) => Effect.Effect<void>
  warn: (message: string) => Effect.Effect<void>
  error: (message: string) => Effect.Effect<void>
  intro: (message: string) => Effect.Effect<void>
  outro: (message: string) => Effect.Effect<void>
  cancel: (message: string) => Effect.Effect<void>
  select: (options: p.SelectOptions<string>) => Effect.Effect<string | symbol, CliError>
  confirm: (options: p.ConfirmOptions) => Effect.Effect<boolean | symbol, CliError>
  spinner: () => ReturnType<typeof p.spinner>
  openBrowser: (url: string) => Effect.Effect<void>
}>()('inalia/Terminal') {}

export const TerminalLive = Layer.succeed(Terminal, {
  info: message => Effect.sync(() => p.log.info(message)),
  success: message => Effect.sync(() => p.log.success(message)),
  warn: message => Effect.sync(() => p.log.warn(message)),
  error: message => Effect.sync(() => p.log.error(message)),
  intro: message => Effect.sync(() => p.intro(message)),
  outro: message => Effect.sync(() => p.outro(message)),
  cancel: message => Effect.sync(() => p.cancel(message)),
  select: options => Effect.tryPromise({ try: () => p.select(options), catch: cause => new CliError('Could not select a talk.', 'unexpected', cause) }),
  confirm: options => Effect.tryPromise({ try: () => p.confirm(options), catch: cause => new CliError('Could not read telemetry consent.', 'configuration', cause) }),
  spinner: () => p.spinner(),
  openBrowser: url => Effect.sync(() => {
    const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'rundll32' : 'xdg-open'
    const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url]
    const child = spawn(command, args, { detached: true, stdio: 'ignore' })
    child.on('error', () => {}) // The URL is also printed for manual opening.
    child.unref()
  }),
})

export class Dependencies extends Context.Service<Dependencies, {
  install: (name: string) => Effect.Effect<void, CliError>
}>()('inalia/Dependencies') {}

export const DependenciesLive = Layer.succeed(Dependencies, {
  // nypm exposes no cancellation handle. Await its child before shutdown rather
  // than abandoning a package-manager process that is still changing the deck.
  install: name => Effect.tryPromise({
    try: () => addDependency(name, { silent: true }),
    catch: cause => new CliError('Could not install slidev-addon-inalia.', 'dependency', cause),
  }).pipe(Effect.asVoid, Effect.uninterruptible),
})

export const ServicesLive = Layer.mergeAll(EnvLive, FilesLive, HttpLive, TerminalLive, DependenciesLive).pipe(Layer.provideMerge(RequestTracingLive))

// Atomic writes are shared by credentials and preferences. The entire commit is
// uninterruptible: once started it either finishes or removes its temporary file.
export const atomicWrite = Effect.fn('files.atomicWrite')(function* (path: string, content: string) {
  const files = yield* Files
  yield* files.mkdir(dirname(path), { recursive: true, mode: 0o700 })
  yield* files.chmod(dirname(path), 0o700)
  const temporary = `${path}.${randomBytes(12).toString('hex')}.tmp`
  yield* Effect.acquireUseRelease(
    Effect.succeed(temporary),
    temporary => files.write(temporary, content, { mode: 0o600, flag: 'wx' }).pipe(
      Effect.andThen(files.rename(temporary, path)), Effect.andThen(files.chmod(path, 0o600)),
    ),
    (temporary, exit) => Exit.isFailure(exit) ? files.remove(temporary).pipe(Effect.orDie) : Effect.void,
  )
}, Effect.uninterruptible)
