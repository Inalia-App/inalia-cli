import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Cause, Deferred, Effect, Exit, Fiber } from 'effect'
import { addDependency } from 'nypm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { optional } from '../src/effects'
import { CliError } from '../src/errors'
import { atomicWrite, Dependencies, Files, Http } from '../src/services'
import { RequestTracing } from '../src/telemetry/tracing'
import { run } from './effect'

vi.mock('nypm', () => ({ addDependency: vi.fn() }))
afterEach(() => vi.unstubAllGlobals())

describe('Effect service boundaries', () => {
  it('does not abandon an in-flight package-manager mutation on interruption', async () => {
    await run(Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      let complete!: () => void
      let completed = false
      vi.mocked(addDependency).mockImplementationOnce(() => new Promise<void>((resolve) => {
        complete = () => { completed = true; resolve() }
        Deferred.doneUnsafe(started, Effect.void)
      }))
      const dependencies = yield* Dependencies
      const installing = yield* dependencies.install('slidev-addon-inalia').pipe(Effect.forkChild)
      yield* Deferred.await(started)
      const interrupting = yield* Fiber.interrupt(installing).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      expect(completed).toBe(false)
      complete()
      yield* Fiber.join(interrupting)
      expect(completed).toBe(true)
      const exit = yield* Fiber.await(installing)
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
    }))
  })

  it('removes partial temporary files if an atomic write fails', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'inalia-atomic-'))
    try {
      await run(Effect.gen(function* () {
        const files = yield* Files
        const partial: typeof Files.Service = {
          ...files,
          write: (path, content, options) => files.write(path, content, options).pipe(
            Effect.andThen(Effect.fail(new CliError('Disk full', 'filesystem'))),
          ),
        }
        const result = yield* Effect.exit(atomicWrite(join(directory, 'credentials.json'), 'secret').pipe(Effect.provideService(Files, partial)))
        expect(Exit.isFailure(result)).toBe(true)
      }))
      expect(await readdir(directory)).toEqual([])
    }
    finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('isolates optional failures and defects, but preserves interruption', async () => {
    expect(await run(Effect.fail('offline').pipe(optional('fallback')))).toBe('fallback')
    expect(await run(Effect.die(new Error('SDK defect')).pipe(optional('fallback')))).toBe('fallback')
    const exit = await run(Effect.exit(Effect.interrupt.pipe(optional('fallback'))))
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
  })

  it('aborts the actual fetch and ends its trace when its fiber is interrupted', async () => {
    let signal: AbortSignal | undefined
    const end = vi.fn()
    await run(Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      vi.stubGlobal('fetch', vi.fn((_url: string, options: RequestInit) => new Promise((_resolve, reject) => {
        signal = options.signal!
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        Deferred.doneUnsafe(started, Effect.void)
      })))
      const tracing = yield* RequestTracing
      tracing.register(() => ({ headers: {}, end }))
      const http = yield* Http
      const fiber = yield* http.request('https://api.inalia.app/api/me').pipe(Effect.forkChild)
      yield* Deferred.await(started)
      yield* Fiber.interrupt(fiber)
    }))
    expect(signal?.aborted).toBe(true)
    expect(end).toHaveBeenCalledExactlyOnceWith(undefined)
  })

  it('does not let optional tracing failures break HTTP requests', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')))
    await run(Effect.gen(function* () {
      const tracing = yield* RequestTracing
      const http = yield* Http
      tracing.register(() => { throw new Error('SDK unavailable') })
      expect((yield* http.request('https://api.inalia.app/api/me')).status).toBe(200)
      tracing.register(() => ({ headers: {}, end: () => { throw new Error('SDK unavailable') } }))
      expect((yield* http.request('https://api.inalia.app/api/me')).status).toBe(200)
    }))
  })
})
