import type { ErrorCategory } from '../errors'

export type Command = 'auth login' | 'auth logout' | 'talk select' | 'slidev setup'
export type Outcome = 'success' | 'partial' | 'cancelled' | 'skipped' | 'failed'
export type Stage = 'command' | 'authentication' | 'talk_list' | 'talk_selection' | 'config_write' | 'dependency_install' | 'slides_write'
export type EventName = 'cli_command_started' | 'cli_command_finished'

export interface EventProperties {
  source: 'cli'
  cli_version: string
  node_version: string
  platform: string
  arch: string
  command: Command
  invocation_id: string
  outcome?: Outcome
  duration_ms?: number
  stage?: Stage
  error_category?: ErrorCategory
}

const common = ['source', 'cli_version', 'node_version', 'platform', 'arch', 'command', 'invocation_id']
const properties: Record<EventName, readonly string[]> = {
  cli_command_started: common,
  cli_command_finished: [...common, 'outcome', 'duration_ms', 'stage', 'error_category'],
}

export function sanitizeProperties(event: string, values: Record<string, unknown>): Record<string, string | number | boolean> | null {
  if (!Object.hasOwn(properties, event))
    return null
  return Object.fromEntries(properties[event as EventName]
    .filter(key => ['string', 'number', 'boolean'].includes(typeof values[key]))
    .map(key => [key, values[key] as string | number | boolean]))
}
