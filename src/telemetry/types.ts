import type { Effect } from 'effect'
import type { TraceRequest } from './tracing'

export type Command = 'auth login' | 'auth logout' | 'talk select' | 'slidev setup'
export type Outcome = 'success' | 'partial' | 'cancelled' | 'skipped' | 'failed'
export type Stage = 'command' | 'authentication' | 'talk_list' | 'talk_selection' | 'config_write' | 'dependency_install' | 'slides_write'

export interface ErrorReporting {
  traceRequest?: TraceRequest
  report: (error: unknown, stage: Stage) => Effect.Effect<void>
  close: () => Effect.Effect<void>
}
