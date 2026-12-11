import { Effect } from 'effect'

// Optional integrations may fail, including defects in third-party SDKs, but
// must not turn SIGINT / SIGTERM into a successful command that keeps running.
export const optional = <B>(fallback: B) => <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A | B, never, R> => effect.pipe(
  Effect.catch(() => Effect.succeed(fallback)),
  Effect.catchDefect(() => Effect.succeed(fallback)),
)

export const ignoreOptional = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<void, never, R> =>
  effect.pipe(optional(undefined), Effect.asVoid)
