import { Layer } from 'effect'
import { ConnectionsLive } from './connection'
import { OAuthLive } from './oauth/client'
import { OAuthStoreLive } from './oauth/store'
import { ServicesLive } from './services'
import { TalksLive } from './talks'
import { TelemetryServiceLive } from './telemetry'
import { TelemetryDestinationsLive } from './telemetry/destinations'
import { TelemetryIdentityLive } from './telemetry/identity'
import { TelemetryPreferencesLive } from './telemetry/preferences'
import { TelemetryFactoriesLive, TelemetryProvidersLive } from './telemetry/providers'

const tier1 = Layer.mergeAll(
  OAuthStoreLive,
  TalksLive,
  TelemetryDestinationsLive,
  TelemetryPreferencesLive,
  TelemetryFactoriesLive,
).pipe(Layer.provideMerge(ServicesLive))

const tier2 = Layer.mergeAll(
  OAuthLive,
  TelemetryIdentityLive,
  TelemetryProvidersLive,
).pipe(Layer.provideMerge(tier1))

export const AppLive = Layer.mergeAll(
  ConnectionsLive,
  TelemetryServiceLive,
).pipe(Layer.provideMerge(tier2))
