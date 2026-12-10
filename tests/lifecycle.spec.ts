import { mkdtemp, rm, stat } from 'node:fs/promises'
import { get } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Cause, Deferred, Effect, Exit, Fiber } from 'effect'
import { TestClock } from 'effect/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CliError } from '../src/errors'
import { accessToken, login, withCredentialLock } from '../src/oauth/client'
import { credentialPath, readCredentials, saveCredentials } from '../src/oauth/store'
import { Files, Http } from '../src/services'
import { run } from './effect'

const endpoint = 'https://inalia.example'
let directory: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'inalia-lifecycle-'))
  vi.stubEnv('XDG_CONFIG_HOME', directory)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  await rm(directory, { recursive: true, force: true })
})

const requestStatus = (url: string) => new Promise<number>((resolve, reject) => {
  get(url, response => { response.resume(); resolve(response.statusCode!) }).on('error', reject)
})
const metadata = {
  issuer: endpoint, authorization_endpoint: `${endpoint}/authorize`, token_endpoint: `${endpoint}/token`,
  registration_endpoint: `${endpoint}/register`, code_challenge_methods_supported: ['S256'],
}
const ok = (data: unknown) => Effect.succeed({ ok: true, status: 200, data })
const authHttp = {
  request: (url: string) => url.endsWith('/register') ? ok({ client_id: 'client', token_endpoint_auth_method: 'none' }) : ok(metadata),
}

describe('scoped OAuth resources', () => {
  it('rejects invalid callbacks and closes the callback server on interruption', async () => {
    let callback = ''
    await run(Effect.scoped(Effect.gen(function* () {
      const ready = yield* Deferred.make<string>()
      const fiber = yield* login({ open: false, endpoint, onUrl: message => Deferred.succeed(ready, message).pipe(Effect.asVoid) }).pipe(
        Effect.provideService(Http, authHttp), Effect.forkChild,
      )
      const authorization = new URL((yield* Deferred.await(ready)).split('\n')[1])
      callback = authorization.searchParams.get('redirect_uri')!
      expect(yield* Effect.promise(() => requestStatus(callback))).toBe(400)
      yield* Fiber.interrupt(fiber)
    })))
    await expect(requestStatus(callback)).rejects.toThrow()
  })

  it('times out login using the Effect clock and closes the callback server', async () => {
    let callback = ''
    await run(Effect.scoped(Effect.gen(function* () {
      const ready = yield* Deferred.make<string>()
      const fiber = yield* login({ open: false, endpoint, onUrl: message => Deferred.succeed(ready, message).pipe(Effect.asVoid) }).pipe(
        Effect.provideService(Http, authHttp), Effect.forkChild,
      )
      callback = new URL((yield* Deferred.await(ready)).split('\n')[1]).searchParams.get('redirect_uri')!
      yield* TestClock.adjust('3 minutes')
      const exit = yield* Effect.exit(Fiber.join(fiber))
      expect(Exit.isFailure(exit) && String(Cause.squash(exit.cause))).toContain('login timed out')
    })).pipe(Effect.provide(TestClock.layer())))
    await expect(requestStatus(callback)).rejects.toThrow()
  })

  it('closes the callback server when public-client registration fails', async () => {
    let callback = ''
    const request: typeof Http.Service.request = (url, options) => {
      if (!url.endsWith('/register'))
        return ok(metadata)
      callback = JSON.parse(String(options?.body)).redirect_uris[0]
      return Effect.fail(new CliError('Registration failed', 'authentication'))
    }
    await expect(run(login({ endpoint, open: false }).pipe(Effect.provideService(Http, { request })))).rejects.toThrow('Could not reach Inalia authentication')
    await expect(requestStatus(callback)).rejects.toThrow()
  })

  it('releases credential locks on failure and interruption', async () => {
    await expect(run(withCredentialLock(endpoint, Effect.fail(new CliError('Failed', 'authentication'))))).rejects.toThrow('Failed')
    await expect(stat(`${credentialPath(endpoint)}.lock`)).rejects.toMatchObject({ code: 'ENOENT' })
    await run(Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const fiber = yield* withCredentialLock(endpoint, Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))).pipe(Effect.forkChild)
      yield* Deferred.await(started)
      yield* Fiber.interrupt(fiber)
    }))
    await expect(stat(`${credentialPath(endpoint)}.lock`)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('interrupts a waiting lock acquisition without removing another owner’s lock', async () => {
    await run(Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const owner = yield* withCredentialLock(endpoint, Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))).pipe(Effect.forkChild)
      yield* Deferred.await(started)
      const action = vi.fn()
      const waiter = yield* withCredentialLock(endpoint, Effect.sync(action)).pipe(Effect.forkChild)
      yield* Effect.sleep('20 millis')
      yield* Fiber.interrupt(waiter)
      const files = yield* Files
      yield* files.stat(`${credentialPath(endpoint)}.lock`)
      expect(action).not.toHaveBeenCalled()
      yield* Fiber.interrupt(owner)
    }))
    await expect(stat(`${credentialPath(endpoint)}.lock`)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('persists rotated refresh tokens before honoring interruption', async () => {
    await run(Effect.gen(function* () {
      yield* saveCredentials(endpoint, {
        client_id: 'client', token_endpoint: `${endpoint}/token`, access_token: 'expired', refresh_token: 'old', expires_at: 0, scopes: ['slidev:read'],
      })
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const request: typeof Http.Service.request = () => Effect.gen(function* () {
        yield* Deferred.succeed(started, undefined)
        yield* Deferred.await(release)
        return { ok: true, status: 200, data: { access_token: 'new-access', refresh_token: 'rotated', token_type: 'Bearer', expires_in: 3600, scope: 'slidev:read' } }
      })
      const fiber = yield* accessToken(endpoint).pipe(Effect.provideService(Http, { request }), Effect.forkChild)
      yield* Deferred.await(started)
      const interrupt = yield* Fiber.interrupt(fiber).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(interrupt)
      expect((yield* readCredentials(endpoint)).refresh_token).toBe('rotated')
    }))
    await expect(stat(`${credentialPath(endpoint)}.lock`)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('HTTP cancellation', () => {
  it('aborts the actual fetch when its fiber is interrupted', async () => {
    let signal: AbortSignal | undefined
    await run(Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      vi.stubGlobal('fetch', vi.fn((_url: string, options: RequestInit) => new Promise((_resolve, reject) => {
        signal = options.signal!
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        Deferred.doneUnsafe(started, Effect.void)
      })))
      const http = yield* Http
      const fiber = yield* http.request(`${endpoint}/api/me`).pipe(Effect.forkChild)
      yield* Deferred.await(started)
      yield* Fiber.interrupt(fiber)
    }))
    expect(signal?.aborted).toBe(true)
  })
})
