import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Context, Effect, Layer, Schema } from 'effect'
import { CliError, hasCode } from '../errors'
import { atomicWrite, Env, Files } from '../services'

export const Credentials = Schema.Struct({
  client_id: Schema.NonEmptyString,
  token_endpoint: Schema.NonEmptyString,
  access_token: Schema.NonEmptyString,
  refresh_token: Schema.NonEmptyString,
  expires_at: Schema.Finite,
  scopes: Schema.Array(Schema.String),
})
export type Credentials = typeof Credentials.Type
export const StoredCredentials = Schema.Struct({ ...Credentials.fields, endpoint: Schema.String })
export type StoredCredentials = typeof StoredCredentials.Type

// Pure validation remains synchronous; callers at effect boundaries use Effect.try.
export function normalizeEndpoint(value = 'https://api.inalia.app'): string {
  let url: URL
  try {
    url = new URL(value)
  }
  catch {
    throw new CliError('Inalia endpoint must be a valid server origin.', 'configuration')
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
    || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new CliError('Inalia endpoint must be an HTTPS origin (HTTP is allowed only on loopback).', 'configuration')
  }
  return url.origin
}

export const endpointEffect = (value: string) => Effect.try({ try: () => normalizeEndpoint(value), catch: error => error as CliError })

export function credentialPath(endpoint: string, configHome?: string): string {
  const key = createHash('sha256').update(normalizeEndpoint(endpoint)).digest('hex')
  return join(configHome || join(homedir(), '.config'), 'inalia', 'slidev', `${key}.json`)
}

export const readCredentials = Effect.fn('credentials.read')(function* (endpoint: string) {
  endpoint = yield* endpointEffect(endpoint)
  const files = yield* Files
  const env = yield* Env
  return yield* Effect.gen(function* () {
    const content = yield* files.read(credentialPath(endpoint, env.get('XDG_CONFIG_HOME')))
    const data = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(StoredCredentials))(content)
    if (data.endpoint !== endpoint)
      return yield* Effect.fail(new CliError('Unexpected credentials origin.', 'authentication'))
    return data
  }).pipe(Effect.mapError(error => new CliError(
    hasCode(error, 'ENOENT') ? 'Sign in first with: npx inalia auth login' : 'Cannot read Inalia credentials. Sign in again with: npx inalia auth login',
    'authentication',
  )))
})

export const saveCredentials = Effect.fn('credentials.save')(function* (endpoint: string, data: Credentials) {
  endpoint = yield* endpointEffect(endpoint)
  const env = yield* Env
  yield* atomicWrite(credentialPath(endpoint, env.get('XDG_CONFIG_HOME')), JSON.stringify({ ...data, endpoint }))
})

export const deleteCredentials = Effect.fn('credentials.delete')(function* (endpoint: string) {
  endpoint = yield* endpointEffect(endpoint)
  const files = yield* Files
  const env = yield* Env
  yield* files.remove(credentialPath(endpoint, env.get('XDG_CONFIG_HOME')))
})

export class OAuthStore extends Context.Service<OAuthStore, {
  read: (endpoint: string) => Effect.Effect<StoredCredentials, CliError>
  save: (endpoint: string, data: Credentials) => Effect.Effect<void, CliError>
  remove: (endpoint: string) => Effect.Effect<void, CliError>
  path: (endpoint: string) => Effect.Effect<string, CliError>
}>()('inalia/OAuthStore') {}

export const OAuthStoreLive = Layer.effect(OAuthStore, Effect.gen(function* () {
  const context = yield* Effect.context<Files | Env>()
  const env = yield* Env
  return {
    read: endpoint => readCredentials(endpoint).pipe(Effect.provideContext(context)),
    save: (endpoint, data) => saveCredentials(endpoint, data).pipe(Effect.provideContext(context)),
    remove: endpoint => deleteCredentials(endpoint).pipe(Effect.provideContext(context)),
    path: endpoint => endpointEffect(endpoint).pipe(Effect.map(origin => credentialPath(origin, env.get('XDG_CONFIG_HOME')))),
  }
}))
