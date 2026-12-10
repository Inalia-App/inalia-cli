import { Data } from 'effect'

export type ErrorCategory = 'authentication' | 'configuration' | 'connection' | 'filesystem' | 'dependency' | 'unexpected'

export class CliError extends Data.TaggedError('CliError')<{
  readonly message: string
  readonly category: ErrorCategory
  readonly cause?: unknown
}> {
  constructor(message: string, category: ErrorCategory, cause?: unknown) {
    super({ message, category, cause })
  }
}

export function errorCategory(error: unknown): ErrorCategory {
  if (error instanceof CliError)
    return error.category
  if (error instanceof Error && 'code' in error) {
    if (['ENOENT', 'EACCES', 'EPERM', 'ENOSPC', 'EROFS', 'EISDIR', 'ENOTDIR', 'EMFILE', 'EBUSY'].includes(String(error.code)))
      return 'filesystem'
    if (['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT', 'EADDRINUSE', 'EAI_AGAIN'].includes(String(error.code)))
      return 'connection'
  }
  return 'unexpected'
}

export function hasCode(error: unknown, code: string): boolean {
  return error instanceof CliError ? hasCode(error.cause, code)
    : error instanceof Error && 'code' in error && error.code === code
}
