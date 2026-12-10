import type { Connection } from '../connection'
import { cliEndpoint } from '../connection'
import { readCredentials } from '../oauth/store'

export async function resolveAnalyticsUserId(connection?: Connection): Promise<number | undefined> {
  try {
    const endpoint = connection?.endpoint ?? cliEndpoint()
    // IDs from self-hosted or development servers must not collide with production accounts.
    if (new URL(endpoint).origin !== 'https://api.inalia.app')
      return undefined
    // Telemetry must not refresh credentials or change the authentication lifecycle.
    const credentials = connection ? undefined : await readCredentials(endpoint)
    if (!connection && (!credentials || credentials.expires_at <= Date.now()))
      return undefined
    const token = connection?.token ?? credentials!.access_token
    const auth = connection?.auth ?? 'oauth'
    const response = await fetch(`https://api.inalia.app/api/${auth === 'oauth' ? 'slidev/' : ''}me`, {
      headers: { Authorization: `Bearer ${token.trim()}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(1000),
    })
    if (!response.ok)
      return undefined
    const data = await response.json() as { data?: { id?: unknown } }
    if (typeof data.data?.id === 'number' && Number.isSafeInteger(data.data.id) && data.data.id > 0)
      return data.data.id
  }
  catch {
    // Account linking is optional and must never affect authentication or commands.
  }
  return undefined
}
