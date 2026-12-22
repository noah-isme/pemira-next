import { isApiError } from './apiClient'

/** No answer in time. The request may still have been carried out. */
export class DeadlineError extends Error {
  constructor() {
    super('Server tidak menjawab tepat waktu.')
    this.name = 'DeadlineError'
  }
}

/** Aborts `send` after `ms` and rejects at once, also if the browser is slow to give the request up. */
export function withDeadline<T>(ms: number, send: (signal: AbortSignal) => Promise<T>, outer?: AbortSignal): Promise<T> {
  const controller = new AbortController()
  return new Promise<T>((resolve, reject) => {
    const giveUp = (reason: unknown) => {
      reject(reason)
      controller.abort(reason)
    }
    const onOuterAbort = () => giveUp(outer?.reason)
    if (outer?.aborted) return onOuterAbort()
    const timer = setTimeout(() => giveUp(new DeadlineError()), ms)
    outer?.addEventListener('abort', onOuterAbort)
    send(controller.signal)
      .then(resolve, reject)
      .finally(() => {
        clearTimeout(timer)
        outer?.removeEventListener('abort', onOuterAbort)
      })
  })
}

/** The request ended without an answer that says what became of it: no response, or a server failure. */
export const isUncertain = (e: unknown): boolean => !isApiError(e) || e.status >= 500

/** Resolves after `ms`, but not before the browser is online again. Rejects when `signal` aborts. */
export const waitOnline = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    const cleanUp = () => {
      clearTimeout(timer)
      window.removeEventListener('online', done)
      signal?.removeEventListener('abort', onAbort)
    }
    const done = () => {
      cleanUp()
      resolve()
    }
    const onAbort = () => {
      cleanUp()
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      if (navigator.onLine) done()
      else window.addEventListener('online', done)
    }, ms)
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort)
  })

/** Repeats a request that is safe to repeat while its outcome is uncertain; then throws the last error. */
export async function retryUncertain<T>(send: () => Promise<T>, delaysMs: readonly number[], signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await send()
    } catch (e) {
      if (signal?.aborted || !isUncertain(e) || attempt >= delaysMs.length) throw e
      const asked = isApiError(e) && e.retryAfter ? e.retryAfter * 1000 : 0
      await waitOnline(Math.max(delaysMs[attempt], asked), signal)
    }
  }
}
