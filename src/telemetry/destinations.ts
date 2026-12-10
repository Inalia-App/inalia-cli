export interface Destinations {
  posthogApiKey: string
  posthogHost: string
  sentryDsn: string
}

declare const __INALIA_TELEMETRY__: Destinations

export function destinations(): Destinations {
  return __INALIA_TELEMETRY__
}
