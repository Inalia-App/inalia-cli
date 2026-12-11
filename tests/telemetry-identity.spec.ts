import { Effect, Layer } from 'effect'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CliError } from '../src/errors'
import { OAuthStore } from '../src/oauth/store'
import { Http } from '../src/services'
import { resolveAnalyticsUserId as resolveAnalyticsUserIdEffect } from '../src/telemetry/identity'
import { envLayer, run } from './effect'

const request = vi.fn<typeof Http.Service.request>()
const read = vi.fn<typeof OAuthStore.Service.read>()
const connection = { endpoint: 'https://api.inalia.app', token: 'secret', auth: 'token' as const }

const TestLayer = Layer.mergeAll(
  envLayer({ INALIA_ENDPOINT: 'https://api.inalia.app' }),
  Layer.succeed(Http, { request }),
  Layer.succeed(OAuthStore, {
    read,
    save: () => Effect.void,
    remove: () => Effect.void,
    path: () => Effect.succeed('/config/inalia/slidev/test.json'),
  }),
)

const resolveAnalyticsUserId = (conn?: typeof connection) =>
  run(resolveAnalyticsUserIdEffect(conn).pipe(Effect.provide(TestLayer)))

beforeEach(() => {
  vi.resetAllMocks()
  read.mockReturnValue(Effect.fail(new CliError('Sign in first', 'authentication')))
})

describe('analytics account discovery', () => {
  it('resolves token accounts without exposing other account fields', async () => {
    request.mockReturnValue(Effect.succeed({ ok: true, status: 200, data: { data: { id: 42, email: 'private' } } }))
    expect(await resolveAnalyticsUserId(connection)).toBe(42)
    expect(request).toHaveBeenCalledWith('https://api.inalia.app/api/me', {
      headers: { Authorization: 'Bearer secret' }, timeout: 1000,
    })
    expect(read).not.toHaveBeenCalled()
  })

  it('discovers the existing OAuth account without refreshing credentials', async () => {
    read.mockReturnValue(Effect.succeed({
      endpoint: connection.endpoint, access_token: 'oauth-secret', expires_at: Date.now() + 60000,
      client_id: 'client', refresh_token: 'refresh-secret', token_endpoint: `${connection.endpoint}/oauth/token`, scopes: ['slidev:read'],
    }))
    request.mockReturnValue(Effect.succeed({ ok: true, status: 200, data: { data: { id: 7 } } }))
    expect(await resolveAnalyticsUserId()).toBe(7)
    expect(read).toHaveBeenCalledWith(connection.endpoint)
    expect(request).toHaveBeenCalledWith('https://api.inalia.app/api/slidev/me', {
      headers: { Authorization: 'Bearer oauth-secret' }, timeout: 1000,
    })
  })

  it.each([undefined, null, '42', 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])('ignores invalid account ID %s', async (id) => {
    request.mockReturnValue(Effect.succeed({ ok: true, status: 200, data: { data: { id } } }))
    expect(await resolveAnalyticsUserId(connection)).toBeUndefined()
  })

  it('never discovers accounts for custom servers', async () => {
    expect(await resolveAnalyticsUserId({ ...connection, endpoint: 'https://custom.example' })).toBeUndefined()
    expect(request).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
  })

  it('ignores missing and expired credentials', async () => {
    expect(await resolveAnalyticsUserId()).toBeUndefined()
    read.mockReturnValue(Effect.succeed({
      endpoint: connection.endpoint, access_token: 'expired', expires_at: Date.now() - 1,
      client_id: 'client', refresh_token: 'refresh-secret', token_endpoint: `${connection.endpoint}/oauth/token`, scopes: ['slidev:read'],
    }))
    expect(await resolveAnalyticsUserId()).toBeUndefined()
    expect(request).not.toHaveBeenCalled()
  })

  it('ignores HTTP and network failures', async () => {
    request
      .mockReturnValueOnce(Effect.succeed({ ok: false, status: 401, data: undefined }))
      .mockReturnValueOnce(Effect.fail(new CliError('offline', 'connection')))
    expect(await resolveAnalyticsUserId(connection)).toBeUndefined()
    expect(await resolveAnalyticsUserId(connection)).toBeUndefined()
  })
})
