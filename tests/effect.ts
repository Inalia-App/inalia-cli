import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, Exit, Scope } from 'effect'
import { afterEach, beforeEach } from 'vitest'
import { ServicesLive } from '../src/services'

// One scope per test keeps SDKs and other scoped resources alive until the
// assertions finish, then verifies their finalizers through normal shutdown.
let scope: Scope.Closeable
beforeEach(() => { scope = Scope.makeUnsafe() })
afterEach(() => Effect.runPromise(Scope.close(scope, Exit.void)))

type Services = Scope.Scope | NodeServices.NodeServices | import('../src/services').Files | import('../src/services').Http | import('../src/services').Terminal | import('../src/services').Dependencies

export const run = <A, E>(effect: Effect.Effect<A, E, Services>) =>
  Effect.runPromise(effect.pipe(
    Effect.provide(ServicesLive),
    Effect.provide(NodeServices.layer),
    Effect.provideService(Scope.Scope, scope),
  ))

export const promise = <Args extends unknown[], A, E, R extends Services>(fn: (...args: Args) => Effect.Effect<A, E, R>) =>
  (...args: Args) => run(fn(...args))
