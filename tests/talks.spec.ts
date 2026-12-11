import { Effect } from 'effect'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CliError } from '../src/errors'
import { Http } from '../src/services'
import { fetchUsername as fetchUsernameEffect, listTalks as listTalksEffect } from '../src/talks'

const request = vi.fn<typeof Http.Service.request>()
const fetchUsername = (...args: Parameters<typeof fetchUsernameEffect>) => Effect.runPromise(fetchUsernameEffect(...args).pipe(Effect.provideService(Http, { request })))
const listTalks = (...args: Parameters<typeof listTalksEffect>) => Effect.runPromise(listTalksEffect(...args).pipe(Effect.provideService(Http, { request })))
const response = (data: unknown) => Effect.succeed({ ok: true, status: 200, data })

beforeEach(() => vi.resetAllMocks())

describe('talk selection account discovery', () => {
  it('discovers the token owner before listing their talks', async () => {
    request.mockReturnValueOnce(response({ data: { username: 'owner/name' } })).mockReturnValueOnce(response({ data: [] }))
    const username = await fetchUsername('https://example.com/', ' secret ')
    await listTalks('https://example.com/', username, ' secret ')
    expect(request).toHaveBeenNthCalledWith(1, 'https://example.com/api/me', { headers: { Authorization: 'Bearer secret' } })
    expect(request).toHaveBeenNthCalledWith(2, 'https://example.com/api/owner%2Fname/talks', expect.any(Object))
  })

  it.each([null, {}, { data: {} }, { data: { username: '' } }, { data: { username: ' ' } }])('rejects a missing username: %j', async (data) => {
    request.mockReturnValue(response(data))
    await expect(fetchUsername('https://inalia.app', 'secret')).rejects.toThrow('username is missing')
  })

  it('uses the isolated Slidev routes for OAuth', async () => {
    request.mockReturnValueOnce(response({ data: { username: 'owner' } })).mockReturnValueOnce(response({ data: [] }))
    const username = await fetchUsername('https://inalia.app', 'oauth-secret', 'oauth')
    await listTalks('https://inalia.app', username, 'oauth-secret', 'oauth')
    expect(request).toHaveBeenNthCalledWith(1, 'https://inalia.app/api/slidev/me', { headers: { Authorization: 'Bearer oauth-secret' } })
    expect(request).toHaveBeenNthCalledWith(2, 'https://inalia.app/api/slidev/owner/talks', expect.any(Object))
  })

  it('reports discovery failures without disclosing credentials', async () => {
    request.mockReturnValue(Effect.fail(new CliError('secret', 'connection')))
    await expect(fetchUsername('https://inalia.app', 'secret')).rejects.toThrow('Could not discover the Inalia account.')
  })

  it('rejects non-HTTP discovery endpoints before sending credentials', async () => {
    await expect(fetchUsername('ftp://example.com', 'secret')).rejects.toThrow('HTTP(S)')
    expect(request).not.toHaveBeenCalled()
  })
})

describe('talk selection list', () => {
  it('requests all talks using the configured endpoint and bearer token', async () => {
    const talks = [{ number: 2, title: 'My talk' }, { number: 1, title: 'My talk' }]
    request.mockReturnValue(response({ data: talks }))
    expect(await listTalks('https://example.com/', ' speaker ', ' secret ')).toEqual(talks)
    expect(request).toHaveBeenCalledWith('https://example.com/api/speaker/talks', { headers: { Authorization: 'Bearer secret' } })
  })

  it('allows an empty account', async () => {
    request.mockReturnValue(response({ data: [] }))
    expect(await listTalks('https://inalia.app', 'speaker', 'secret')).toEqual([])
  })

  it('reports request failures without disclosing credentials', async () => {
    request.mockReturnValue(Effect.fail(new CliError('secret', 'connection')))
    await expect(listTalks('https://inalia.app', 'speaker', 'secret')).rejects.toThrow('Could not list talks.')
  })

  it.each([null, {}, { data: {} }, { data: [null] }, { data: [{ title: 'Missing number' }] }, { data: [{ number: {}, title: 'Invalid number' }] }])('rejects an invalid response: %j', async (data) => {
    request.mockReturnValue(response(data))
    await expect(listTalks('https://inalia.app', 'speaker', 'secret')).rejects.toThrow('Unexpected talk list response.')
  })

  it('rejects unsuccessful HTTP responses', async () => {
    request.mockReturnValue(Effect.succeed({ ok: false, status: 403, data: undefined }))
    await expect(listTalks('https://inalia.app', 'speaker', 'secret')).rejects.toThrow('Could not list talks.')
  })

  it('rejects non-HTTP endpoints before sending credentials', async () => {
    await expect(listTalks('ftp://example.com', 'speaker', 'secret')).rejects.toThrow('HTTP(S)')
    expect(request).not.toHaveBeenCalled()
  })
})
