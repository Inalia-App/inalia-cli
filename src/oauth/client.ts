import type { Server } from 'node:http'
import type { Credentials } from './store'
import { Buffer } from 'node:buffer'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { dirname } from 'node:path'
import { Clock, Context, Deferred, Effect, Layer, Schema } from 'effect'
import { CliError, hasCode } from '../errors'
import { Env, Files, Http, Terminal } from '../services'
import { oauthPage } from './page'
import { endpointEffect, normalizeEndpoint, OAuthStore } from './store'

export interface LoginOptions {
  endpoint?: string
  open?: boolean
  readOnly?: boolean
  onUrl?: (message: string) => Effect.Effect<void>
}

const AuthorizationMetadata = Schema.Struct({
  issuer: Schema.String,
  authorization_endpoint: Schema.String,
  token_endpoint: Schema.String,
  registration_endpoint: Schema.String,
  code_challenge_methods_supported: Schema.Array(Schema.String),
})
const ClientRegistration = Schema.Struct({
  client_id: Schema.NonEmptyString,
  token_endpoint_auth_method: Schema.Literal('none'),
  client_secret: Schema.optionalKey(Schema.Unknown),
})
const TokenResponse = Schema.Struct({
  access_token: Schema.NonEmptyString,
  refresh_token: Schema.NonEmptyString,
  token_type: Schema.String,
  expires_in: Schema.Finite.check(Schema.isGreaterThan(0)),
  scope: Schema.String,
})

type TokenData = Pick<Credentials, 'access_token' | 'refresh_token' | 'expires_at' | 'scopes'>
export const READ_SCOPE = 'slidev:read'
export const PRESENT_SCOPE = 'slidev:present'

export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url')
}

const oauthEndpoint = Effect.gen(function* () {
  const env = yield* Env
  return yield* endpointEffect(env.get('INALIA_OAUTH_ENDPOINT')?.trim() || 'https://oauth.inalia.app')
})

export function trustedUrl(value: string, endpoint: string): string {
  try {
    const url = new URL(value)
    if (url.origin === normalizeEndpoint(endpoint) && !url.username && !url.password && !url.hash)
      return url.href
  }
  catch {}
  throw new CliError('OAuth endpoint must belong to the configured Inalia origin.', 'authentication')
}
const trusted = (value: string, endpoint: string) => Effect.try({ try: () => trustedUrl(value, endpoint), catch: error => error as CliError })

const jsonRequest = Effect.fn('oauth.request')(function* (url: string, options: RequestInit = {}) {
  const http = yield* Http
  const response = yield* http.request(url, options).pipe(Effect.mapError(() =>
    new CliError('Could not reach Inalia authentication. Check your connection and server configuration.', 'connection')))
  if (!response.ok)
    return yield* Effect.fail(new CliError(`Inalia authentication failed (HTTP ${response.status}). Sign in again if access was revoked.`, 'authentication'))
  return response.data
})

const tokenData = Effect.fn('oauth.tokenData')(function* (data: unknown, requiredScopes: readonly string[]) {
  const invalid = () => new CliError('Inalia did not grant the requested Slidev permissions.', 'authentication')
  const token = yield* Schema.decodeUnknownEffect(TokenResponse)(data).pipe(Effect.mapError(invalid))
  const scopes = token.scope.split(' ')
  if (token.token_type.toLowerCase() !== 'bearer' || !requiredScopes.every(scope => scopes.includes(scope)))
    return yield* Effect.fail(invalid())
  return {
    access_token: token.access_token,
    refresh_token: token.refresh_token,
    expires_at: (yield* Clock.currentTimeMillis) + token.expires_in * 1000,
    scopes,
  } satisfies TokenData
})

const closeServer = (server: Server) => Effect.callback<void>((resume) => {
  server.closeAllConnections()
  server.close(() => resume(Effect.void))
})

export const login = (options: LoginOptions = {}) => Effect.scoped(Effect.gen(function* () {
  let { endpoint = 'https://api.inalia.app' } = options
  const { open = true, readOnly = false, onUrl } = options
  endpoint = yield* endpointEffect(endpoint)
  const terminal = yield* Terminal
  const issuer = yield* oauthEndpoint
  const metadata = yield* jsonRequest(`${issuer}/.well-known/oauth-authorization-server`).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(AuthorizationMetadata)),
    Effect.mapError(error => error instanceof CliError ? error : new CliError('Invalid Inalia OAuth metadata. PKCE S256 is required.', 'authentication')),
  )
  if (metadata.issuer !== issuer && metadata.issuer !== `${issuer}/`)
    return yield* Effect.fail(new CliError('Unexpected OAuth issuer.', 'authentication'))
  const authorizationEndpoint = yield* trusted(metadata.authorization_endpoint, endpoint)
  const tokenEndpoint = yield* trusted(metadata.token_endpoint, issuer)
  const registrationEndpoint = yield* trusted(metadata.registration_endpoint, issuer)
  if (!metadata.code_challenge_methods_supported.includes('S256'))
    return yield* Effect.fail(new CliError('Inalia must support PKCE S256.', 'authentication'))

  const verifier = randomBytes(48).toString('base64url')
  const state = randomBytes(32).toString('base64url')
  const callback = yield* Deferred.make<string, CliError>()
  const server = yield* Effect.acquireRelease(
    Effect.sync(() => createServer((request, response) => {
      response.setHeader('Cache-Control', 'no-store')
      response.setHeader('Content-Type', 'text/html; charset=utf-8')
      response.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
      response.setHeader('X-Content-Type-Options', 'nosniff')
      response.setHeader('Referrer-Policy', 'no-referrer')
      const url = new URL(request.url || '/', 'http://127.0.0.1')
      const receivedState = Buffer.from(url.searchParams.get('state') || '')
      const expectedState = Buffer.from(state)
      if (request.method !== 'GET' || url.pathname !== '/callback'
        || receivedState.length !== expectedState.length || !timingSafeEqual(receivedState, expectedState)) {
        response.writeHead(400).end(oauthPage('invalid'))
        return
      }
      if (url.searchParams.has('error')) {
        response.writeHead(400).end(oauthPage('denied'))
        Deferred.doneUnsafe(callback, Effect.fail(new CliError('Inalia authorization was denied.', 'authentication')))
        return
      }
      const code = url.searchParams.get('code')
      if (!code) {
        response.writeHead(400).end(oauthPage('missing'))
        return
      }
      response.end(oauthPage('received'))
      Deferred.doneUnsafe(callback, Effect.succeed(code))
    })),
    closeServer,
  )
  yield* Effect.callback<void, CliError>((resume) => {
    const onError = (cause: Error) => resume(Effect.fail(new CliError('Cannot start the Inalia OAuth callback server.', 'connection', cause)))
    server.once('error', onError)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', onError)
      resume(Effect.void)
    })
    return Effect.sync(() => server.removeListener('error', onError))
  })
  // The timer is scoped too: registration failures and interruption cancel it.
  yield* Deferred.fail(callback, new CliError('Inalia login timed out. Please try again.', 'authentication')).pipe(
    Effect.delay('3 minutes'), Effect.forkScoped,
  )
  const address = server.address()
  if (!address || typeof address === 'string')
    return yield* Effect.fail(new CliError('Cannot start the Inalia OAuth callback server.', 'connection'))
  const redirectUri = `http://127.0.0.1:${address.port}/callback`
  const client = yield* jsonRequest(registrationEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Inalia for Slidev', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' }),
  }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(ClientRegistration)),
    Effect.mapError(error => error instanceof CliError ? error : new CliError('Inalia must register a public OAuth client.', 'authentication')),
  )
  if (client.client_secret)
    return yield* Effect.fail(new CliError('Inalia must register a public OAuth client.', 'authentication'))
  const scopes = readOnly ? [READ_SCOPE] : [READ_SCOPE, PRESENT_SCOPE]
  const authorization = new URL(authorizationEndpoint)
  authorization.search = new URLSearchParams({
    client_id: client.client_id, redirect_uri: redirectUri, response_type: 'code', scope: scopes.join(' '), state,
    code_challenge: pkceChallenge(verifier), code_challenge_method: 'S256', prompt: 'consent',
  }).toString()
  yield* (onUrl ?? terminal.info)(`Open this URL to sign in to Inalia:\n${authorization.href}`)
  if (open)
    yield* terminal.openBrowser(authorization.href)
  const code = yield* Deferred.await(callback)
  const data = yield* jsonRequest(tokenEndpoint, {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: client.client_id, redirect_uri: redirectUri, code, code_verifier: verifier }),
  })
  const credentials = { client_id: client.client_id, token_endpoint: tokenEndpoint, ...yield* tokenData(data, scopes) }
  const store = yield* OAuthStore
  yield* withCredentialLock(endpoint, store.save(endpoint, credentials))
}))

// A filesystem lock is still necessary: fibers in other processes also rotate
// this refresh token. Acquisition and release cannot be interrupted halfway.
export const withCredentialLock = <A, E, R>(endpoint: string, action: Effect.Effect<A, E, R>) => Effect.scoped(Effect.gen(function* () {
  endpoint = yield* endpointEffect(endpoint)
  const files = yield* Files
  const store = yield* OAuthStore
  const lock = `${yield* store.path(endpoint)}.lock`
  yield* files.mkdir(dirname(lock), { recursive: true, mode: 0o700 })
  for (let attempt = 0; attempt < 100; attempt++) {
    const acquired = yield* Effect.acquireRelease(
      files.mkdir(lock, { mode: 0o700 }),
      () => files.remove(lock, true).pipe(Effect.orDie),
    ).pipe(
      Effect.as(true),
      Effect.catch(error => hasCode(error, 'EEXIST') ? Effect.succeed(false) : Effect.fail(error)),
    )
    if (acquired)
      return yield* action
    const info = yield* files.stat(lock).pipe(Effect.catch(() => Effect.succeed(undefined)))
    if (info && Date.now() - info.mtimeMs > 60000)
      yield* files.remove(lock, true)
    yield* Effect.sleep('200 millis')
  }
  return yield* Effect.fail(new CliError('Inalia credentials are busy. Try again shortly.', 'authentication'))
}))

export const accessToken = Effect.fn('oauth.accessToken')(function* (endpoint: string) {
  endpoint = yield* endpointEffect(endpoint)
  const store = yield* OAuthStore
  const credentials = yield* store.read(endpoint)
  if (credentials.expires_at > (yield* Clock.currentTimeMillis) + 60000)
    return credentials.access_token
  return yield* withCredentialLock(endpoint, Effect.gen(function* () {
    const current = yield* store.read(endpoint)
    if (current.expires_at > (yield* Clock.currentTimeMillis) + 60000)
      return current.access_token
    // Once rotation starts, persist the replacement before honoring a signal.
    // Aborting after the server rotates but before saving would lose the session.
    // The HTTP adapter still enforces its 15-second deadline.
    return yield* Effect.uninterruptible(Effect.gen(function* () {
      const issuer = yield* oauthEndpoint
      const data = yield* jsonRequest(yield* trusted(current.token_endpoint, issuer), {
        method: 'POST',
        body: new URLSearchParams({ grant_type: 'refresh_token', client_id: current.client_id, refresh_token: current.refresh_token }),
      })
      const updated = { ...current, ...yield* tokenData(data, current.scopes) }
      yield* store.save(endpoint, updated)
      return updated.access_token
    }))
  }))
})

export const logout = Effect.fn('oauth.logout')(function* (endpoint = 'https://api.inalia.app') {
  endpoint = yield* endpointEffect(endpoint)
  const store = yield* OAuthStore
  yield* Effect.gen(function* () {
    yield* accessToken(endpoint)
    yield* withCredentialLock(endpoint, Effect.gen(function* () {
      const current = yield* store.read(endpoint)
      const http = yield* Http
      const response = yield* http.request(`${endpoint}/api/slidev/logout`, {
        method: 'POST', headers: { Authorization: `Bearer ${current.access_token}` }, json: false,
      })
      if (!response.ok)
        return yield* Effect.fail(new CliError('Remote revocation failed', 'authentication'))
    }).pipe(Effect.ensuring(store.remove(endpoint).pipe(Effect.orDie))))
  }).pipe(Effect.catch(() => store.remove(endpoint).pipe(Effect.andThen(
    Effect.fail(new CliError('Remote revocation failed. Local credentials were removed; ask your Inalia administrator to revoke the authorization.', 'authentication')),
  ))))
})

export class OAuth extends Context.Service<OAuth, {
  login: (options?: LoginOptions) => Effect.Effect<void, CliError>
  accessToken: (endpoint: string) => Effect.Effect<string, CliError>
  logout: (endpoint?: string) => Effect.Effect<void, CliError>
}>()('inalia/OAuth') {}

export const OAuthLive = Layer.effect(OAuth, Effect.gen(function* () {
  const context = yield* Effect.context<Env | Files | Http | Terminal | OAuthStore>()
  return {
    login: options => login(options).pipe(Effect.provideContext(context)),
    accessToken: endpoint => accessToken(endpoint).pipe(Effect.provideContext(context)),
    logout: endpoint => logout(endpoint).pipe(Effect.provideContext(context)),
  }
}))
