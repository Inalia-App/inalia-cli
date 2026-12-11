import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, Exit, Layer, Scope } from 'effect'
import { afterEach, beforeEach } from 'vitest'
import { OAuthStoreLive } from '../src/oauth/store'
import { Env, ServicesLive } from '../src/services'
import { TelemetryFactoriesLive } from '../src/telemetry/providers'

// One scope per test keeps SDKs and other scoped resources alive until the
// assertions finish, then verifies their finalizers through normal shutdown.
let scope: Scope.Closeable
beforeEach(() => { scope = Scope.makeUnsafe() })
afterEach(() => Effect.runPromise(Scope.close(scope, Exit.void)))

export const envLayer = (values: Record<string, string | undefined> = {}, isTTY = false) =>
  Layer.succeed(Env, { get: name => values[name], isTTY: () => isTTY })

const BaseLive = Layer.mergeAll(OAuthStoreLive, TelemetryFactoriesLive).pipe(Layer.provideMerge(ServicesLive))

type Services = Scope.Scope | NodeServices.NodeServices | Layer.Success<typeof BaseLive>

export const run = <A, E>(effect: Effect.Effect<A, E, Services>) =>
  Effect.runPromise(effect.pipe(
    Effect.provide(Layer.fresh(BaseLive)),
    Effect.provide(NodeServices.layer),
    Effect.provideService(Scope.Scope, scope),
  ))
