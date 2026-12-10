import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { Effect, Schema } from 'effect'
import { CliError, hasCode } from '../errors'
import { atomicWrite, Files } from '../services'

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

export function credentialPath(endpoint: string): string {
  const key = createHash('sha256').update(normalizeEndpoint(endpoint)).digest('hex')
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'inalia', 'slidev', `${key}.json`)
}

export const readCredentials = Effect.fn('credentials.read')(function* (endpoint: string) {
  endpoint = yield* endpointEffect(endpoint)
  const files = yield* Files
  return yield* Effect.gen(function* () {
    const content = yield* files.read(credentialPath(endpoint))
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
  yield* atomicWrite(credentialPath(endpoint), JSON.stringify({ ...data, endpoint }))
})

export const deleteCredentials = Effect.fn('credentials.delete')(function* (endpoint: string) {
  endpoint = yield* endpointEffect(endpoint)
  const files = yield* Files
  yield* files.remove(credentialPath(endpoint))
})
