import type { Connection } from './connection'
import { ofetch } from 'ofetch'
import { CliError } from './errors'

export interface Talk {
  number: string | number
  title: string
  scheduled_at?: string
}

const trailingSlash = /\/$/

function accountUrl(endpoint: string, path: string): URL {
  try {
    const url = new URL(`${endpoint.replace(trailingSlash, '')}/api/${path}`)
    if (['http:', 'https:'].includes(url.protocol))
      return url
  }
  catch {}
  throw new CliError('Inalia endpoint must be an HTTP(S) server origin.', 'configuration')
}

export async function fetchUsername(endpoint: string, apiKey: string, auth: Connection['auth'] = 'token'): Promise<string> {
  const url = accountUrl(endpoint, `${auth === 'oauth' ? 'slidev/' : ''}me`)
  const response = await ofetch(url.href, {
    headers: { Authorization: `Bearer ${apiKey.trim()}`, Accept: 'application/json' },
    timeout: 15000,
    retry: 0,
    redirect: 'error',
  }).catch(() => {
    throw new CliError('Could not discover the Inalia account. Check your connection and account access.', 'connection')
  })
  const username = response?.data?.username
  if (typeof username !== 'string' || !username.trim())
    throw new CliError('Inalia account discovery failed: username is missing.', 'connection')
  return username
}

export async function listTalks(endpoint: string, username: string, apiKey: string, auth: Connection['auth'] = 'token'): Promise<Talk[]> {
  const url = accountUrl(endpoint, `${auth === 'oauth' ? 'slidev/' : ''}${encodeURIComponent(username.trim())}/talks`)
  const response = await ofetch(url.href, {
    headers: { Authorization: `Bearer ${apiKey.trim()}`, Accept: 'application/json' },
    timeout: 15000,
    retry: 0,
    redirect: 'error',
  }).catch(() => {
    throw new CliError('Could not list talks. Check your connection, permissions, and account access.', 'connection')
  })
  if (!Array.isArray(response?.data) || response.data.some((talk: Talk | null) => !talk || talk.number == null || typeof talk.title !== 'string'))
    throw new CliError('Unexpected talk list response. Check your Inalia server version.', 'connection')
  return response.data
}
