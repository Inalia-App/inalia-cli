import { Context, Layer } from 'effect'

export interface Destinations {
  posthogApiKey: string
  posthogHost: string
  sentryDsn: string
}

declare const __INALIA_TELEMETRY__: Destinations

export function destinations(): Destinations {
  return __INALIA_TELEMETRY__
}

export class TelemetryDestinations extends Context.Service<TelemetryDestinations, Destinations>()('inalia/TelemetryDestinations') {}

export const TelemetryDestinationsLive = Layer.sync(TelemetryDestinations, destinations)
