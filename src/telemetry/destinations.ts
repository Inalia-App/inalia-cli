import process from 'node:process'

export interface Destinations {
  posthogApiKey: string
  posthogHost: string
  sentryDsn: string
}

declare const __INALIA_TELEMETRY__: Destinations

const bundled: Destinations = typeof __INALIA_TELEMETRY__ === 'undefined'
  ? { posthogApiKey: '', posthogHost: 'https://eu.i.posthog.com', sentryDsn: '' }
  : __INALIA_TELEMETRY__

export function destinations(): Destinations {
  const posthogApiKey = process.env.INALIA_POSTHOG_API_KEY ?? bundled.posthogApiKey
  const posthogHost = process.env.INALIA_POSTHOG_HOST ?? bundled.posthogHost
  const sentryDsn = process.env.INALIA_SENTRY_DSN ?? bundled.sentryDsn
  let validHost = false
  let validDsn = false
  try {
    const host = new URL(posthogHost)
    validHost = host.protocol === 'https:' && !host.username && !host.password && !host.search && !host.hash && host.pathname === '/'
  }
  catch {}
  try {
    const dsn = new URL(sentryDsn)
    validDsn = dsn.protocol === 'https:' && Boolean(dsn.username) && !dsn.password && !dsn.search && !dsn.hash && /^\/\d+$/.test(dsn.pathname)
  }
  catch {}
  return {
    posthogApiKey: validHost && /^phc_[a-zA-Z0-9_-]+$/.test(posthogApiKey) ? posthogApiKey : '',
    posthogHost,
    sentryDsn: validDsn ? sentryDsn : '',
  }
}
