import { Context, Effect, Layer } from 'effect'

export interface RequestTrace {
  headers: Record<string, string>
  end: (status?: number) => void
}

export type TraceRequest = (method: string) => RequestTrace

export class RequestTracing extends Context.Service<RequestTracing, {
  start: (url: string, method: string) => RequestTrace | undefined
  register: (trace: TraceRequest) => () => void
}>()('inalia/RequestTracing') {}

export const RequestTracingLive = Layer.sync(RequestTracing, () => {
  let active: TraceRequest | undefined
  return {
    start: (url, method) => {
      try {
        const target = new URL(url)
        if (target.origin !== 'https://api.inalia.app' || target.username || target.password)
          return undefined
        return active?.(method)
      }
      catch {
        return undefined
      }
    },
    register: (trace) => {
      active = trace
      return () => { if (active === trace) active = undefined }
    },
  }
})
