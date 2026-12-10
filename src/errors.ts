export type ErrorCategory = 'authentication' | 'configuration' | 'connection' | 'filesystem' | 'dependency' | 'unexpected'

export class CliError extends Error {
  constructor(message: string, public readonly category: ErrorCategory) {
    super(message)
    this.name = 'CliError'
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
