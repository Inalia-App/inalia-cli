import { Effect } from 'effect'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readCredentials } from '../src/oauth/store'
import { resolveAnalyticsUserId as resolveAnalyticsUserIdEffect } from '../src/telemetry/identity'
import { promise } from './effect'
const resolveAnalyticsUserId = promise(resolveAnalyticsUserIdEffect)

vi.mock('../src/oauth/store', () => ({ readCredentials: vi.fn() }))
const connection = { endpoint: 'https://api.inalia.app', token: 'secret', auth: 'token' as const }
beforeEach(() => {
  vi.resetAllMocks()
  vi.stubEnv('INALIA_ENDPOINT', 'https://api.inalia.app')
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('analytics account discovery', () => {
  it('resolves token accounts without exposing other account fields', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: { id: 42, email: 'private' } })))
    vi.stubGlobal('fetch', fetcher)
    expect(await resolveAnalyticsUserId(connection)).toBe(42)
    expect(fetcher).toHaveBeenCalledWith('https://api.inalia.app/api/me', expect.objectContaining({
      headers: { Authorization: 'Bearer secret', Accept: 'application/json' }, redirect: 'error', signal: expect.any(AbortSignal),
    }))
    expect(readCredentials).not.toHaveBeenCalled()
  })

  it('discovers the existing OAuth account without refreshing credentials', async () => {
    vi.mocked(readCredentials).mockReturnValue(Effect.succeed({
      endpoint: connection.endpoint, access_token: 'oauth-secret', expires_at: Date.now() + 60000,
      client_id: 'client', refresh_token: 'refresh-secret', token_endpoint: `${connection.endpoint}/oauth/token`, scopes: ['slidev:read'],
    }))
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: { id: 7 } })))
    vi.stubGlobal('fetch', fetcher)
    expect(await resolveAnalyticsUserId()).toBe(7)
    expect(readCredentials).toHaveBeenCalledWith(connection.endpoint)
    expect(fetcher).toHaveBeenCalledWith('https://api.inalia.app/api/slidev/me', expect.anything())
  })

  it.each([undefined, null, '42', 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])('ignores invalid account ID %s', async (id) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: { id } }))))
    expect(await resolveAnalyticsUserId(connection)).toBeUndefined()
  })

  it('never discovers accounts for custom servers', async () => {
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    expect(await resolveAnalyticsUserId({ ...connection, endpoint: 'https://custom.example' })).toBeUndefined()
    expect(fetcher).not.toHaveBeenCalled()
    expect(readCredentials).not.toHaveBeenCalled()
  })

  it('ignores missing and expired credentials', async () => {
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    expect(await resolveAnalyticsUserId()).toBeUndefined()
    vi.mocked(readCredentials).mockReturnValue(Effect.succeed({
      endpoint: connection.endpoint, access_token: 'expired', expires_at: Date.now() - 1,
      client_id: 'client', refresh_token: 'refresh-secret', token_endpoint: `${connection.endpoint}/oauth/token`, scopes: ['slidev:read'],
    }))
    expect(await resolveAnalyticsUserId()).toBeUndefined()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('ignores HTTP and network failures', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('', { status: 401 })).mockRejectedValueOnce(new Error('offline')))
    expect(await resolveAnalyticsUserId(connection)).toBeUndefined()
    expect(await resolveAnalyticsUserId(connection)).toBeUndefined()
  })
})
