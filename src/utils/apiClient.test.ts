import { afterEach, describe, expect, test, vi } from 'vitest'
import { ApiRequestError, apiFetch, apiFetchBlob, apiFetchResponse, apiRequest, apiUrl, onSessionLost, orNullOn404, setAccessLifetime } from './apiClient'

type Seen = { url: string; init: RequestInit }
const seen: Seen[] = []
const respond = (res: Response) =>
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    seen.push({ url, init })
    return res
  }))
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

afterEach(() => {
  vi.unstubAllGlobals()
  setAccessLifetime(0)
  seen.length = 0
})

describe('apiFetch', () => {
  test('JSON body: method, Content-Type, same-origin path under /api/v1; no token of any kind', async () => {
    respond(json({ data: { id: 1 } }))
    expect(await apiFetch('/admin/x', { method: 'PUT', json: { a: 1 } })).toEqual({ data: { id: 1 } })
    const { url, init } = seen[0]
    expect(url).toBe('/api/v1/admin/x')
    expect(init.method).toBe('PUT')
    expect(init.body).toBe('{"a":1}')
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' })
    expect(init.credentials).toBe('same-origin')
  })

  test('multipart: the FormData is sent as is and no Content-Type is set (the browser adds the boundary)', async () => {
    respond(json({ id: 'u' }, 201))
    setAccessLifetime(900)
    const form = new FormData()
    form.append('file', new Blob(['x'], { type: 'image/png' }), 'a.png')
    await apiFetch('/admin/candidates/1/media', { method: 'POST', form })
    expect(seen[0].init.body).toBe(form)
    expect(Object.keys(seen[0].init.headers as object).map((k) => k.toLowerCase())).not.toContain('content-type')
  })

  test('binary: blob, final URL and content type; query strings are encoded', async () => {
    const r = new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'Content-Type': 'image/png' } })
    Object.defineProperty(r, 'url', { value: 'http://storage.test/logo.png' })
    respond(r)
    const out = await apiFetchBlob('/elections/1/candidates/2/media/profile', { query: { t: 5, skip: undefined } })
    expect(seen[0].url).toBe('/api/v1/elections/1/candidates/2/media/profile?t=5')
    expect(out.url).toBe('http://storage.test/logo.png')
    expect(out.contentType).toBe('image/png')
    expect(out.blob.size).toBe(3)
  })

  test('errors carry status, code, message and details of the envelope; a fallback message otherwise', async () => {
    respond(json({ code: 'VALIDATION_ERROR', message: 'slot harus primary atau secondary.', details: { f: 1 } }, 422))
    const e = await apiFetch('/x').catch((x) => x)
    expect(e).toBeInstanceOf(ApiRequestError)
    expect(e).toMatchObject({ status: 422, code: 'VALIDATION_ERROR', message: 'slot harus primary atau secondary.', details: { f: 1 } })
    respond(new Response('boom', { status: 502 }))
    await expect(apiFetchResponse('/x', { errorMessage: 'Gagal' })).rejects.toMatchObject({ status: 502, message: 'Gagal' })
  })

  test('orNullOn404 turns only a 404 into null', async () => {
    respond(json({ code: 'NOT_FOUND', message: 'x' }, 404))
    expect(await orNullOn404(apiFetch('/x'))).toBeNull()
    respond(json({ code: 'FORBIDDEN', message: 'x' }, 403))
    await expect(orNullOn404(apiFetch('/x'))).rejects.toMatchObject({ status: 403 })
  })

  test('204 resolves to undefined; text bodies are returned as text', async () => {
    respond(new Response(null, { status: 204 }))
    expect(await apiFetch('/x', { method: 'DELETE' })).toBeUndefined()
    respond(new Response('plain', { status: 200, headers: { 'Content-Type': 'text/plain' } }))
    expect(await apiFetch('/x')).toBe('plain')
  })
})

describe('apiRequest (legacy call sites)', () => {
  test('sends the body as JSON and keeps the old Content-Type on every request', async () => {
    respond(json({ data: 1 }))
    await apiRequest('/a', { method: 'POST', body: { b: 2 } })
    expect(seen[0].init).toMatchObject({ method: 'POST', body: '{"b":2}' })
    expect(seen[0].init.headers).toEqual({ 'Content-Type': 'application/json' })
    respond(json({ data: 2 }))
    await apiRequest('/b')
    expect(seen[1].init.method).toBe('GET')
    expect(seen[1].init.headers).toMatchObject({ 'Content-Type': 'application/json' })
  })
  test('a custom Content-Type sends the body raw', async () => {
    respond(json({ data: 1 }))
    await apiRequest('/c', { method: 'POST', headers: { 'Content-Type': 'text/csv' }, body: 'a,b' })
    expect(seen[0].init.body).toBe('a,b')
  })
  test('apiUrl keeps an absolute URL and appends to an existing query', () => {
    expect(apiUrl('https://x.test/a?b=1', { c: 2 })).toBe('https://x.test/a?b=1&c=2')
    expect(apiUrl('/a', new URLSearchParams('format=xlsx'))).toBe('/api/v1/a?format=xlsx')
  })
})

describe('session refresh', () => {
  const expired = () => json({ code: 'TOKEN_EXPIRED', message: 'Token sudah kadaluarsa.' }, 401)
  /** Answers per path, in order; the last one repeats. Records what was sent. */
  const serve = (answers: Record<string, (() => Response)[]>) => {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      const path = url.replace('/api/v1', '')
      calls.push(`${init.method} ${path}`)
      const queue = answers[path]
      return (queue.length > 1 ? queue.shift()! : queue[0])()
    }))
    return calls
  }
  const refreshOk = () => json({ expires_in: 900 })
  const refreshLost = () => json({ code: 'INVALID_REFRESH_TOKEN', message: 'x' }, 401)
  const upload = () => {
    const form = new FormData()
    form.append('file', new Blob(['x']), 'a.png')
    return { method: 'POST', form } as const
  }

  test('an expired access token is refreshed and the request repeated once, body included', async () => {
    const calls = serve({ '/a': [expired, () => json({ data: 1 })], '/auth/refresh': [refreshOk] })
    expect(await apiFetch('/a', { method: 'POST', json: { b: 1 } })).toEqual({ data: 1 })
    expect(calls).toEqual(['POST /a', 'POST /auth/refresh', 'POST /a'])
  })

  test('it is repeated only once', async () => {
    const calls = serve({ '/a': [expired], '/auth/refresh': [refreshOk] })
    await expect(apiFetch('/a')).rejects.toMatchObject({ status: 401 })
    expect(calls).toEqual(['GET /a', 'POST /auth/refresh', 'GET /a'])
  })

  test('requests that expire together share one refresh', async () => {
    const ok = () => json({ data: 1 })
    const calls = serve({ '/a': [expired, ok], '/b': [expired, ok], '/auth/refresh': [refreshOk] })
    await Promise.all([apiFetch('/a'), apiFetch('/b')])
    expect(calls.filter((c) => c.endsWith('/auth/refresh'))).toHaveLength(1)
  })

  test('an upload is preceded by a refresh when the age of the token is unknown, not when it is fresh, and never repeated', async () => {
    let calls = serve({ '/up': [() => json({ id: 1 })], '/auth/refresh': [refreshOk] })
    await apiFetch('/up', upload())
    await apiFetch('/up', upload())
    expect(calls).toEqual(['POST /auth/refresh', 'POST /up', 'POST /up'])
    calls = serve({ '/up': [expired], '/auth/refresh': [refreshOk] })
    await expect(apiFetch('/up', upload())).rejects.toMatchObject({ status: 401 })
    expect(calls.filter((c) => c === 'POST /up')).toHaveLength(1)
  })

  test('a refused refresh ends the session: listeners are told, the upload is not sent, the original error is thrown', async () => {
    const lost = vi.fn()
    const off = onSessionLost(lost)
    let calls = serve({ '/up': [() => json({})], '/auth/refresh': [refreshLost] })
    await expect(apiFetch('/up', upload())).rejects.toMatchObject({ status: 401, code: 'SESSION_ENDED' })
    expect(calls).toEqual(['POST /auth/refresh'])
    calls = serve({ '/a': [expired], '/auth/refresh': [refreshLost] })
    await expect(apiFetch('/a')).rejects.toMatchObject({ code: 'TOKEN_EXPIRED' })
    expect(calls).toEqual(['GET /a', 'POST /auth/refresh'])
    expect(lost).toHaveBeenCalledTimes(2)
    off()
  })

  test('a refresh that could not be answered (503) does not end the session', async () => {
    const lost = vi.fn()
    const off = onSessionLost(lost)
    serve({ '/a': [expired], '/auth/refresh': [() => json({ code: 'SERVICE_UNAVAILABLE', message: 'x' }, 503)] })
    await expect(apiFetch('/a')).rejects.toMatchObject({ code: 'TOKEN_EXPIRED' })
    expect(lost).not.toHaveBeenCalled()
    off()
  })

  test.each([
    ['/auth/login', 'INVALID_CREDENTIALS'],
    ['/auth/logout', 'UNAUTHORIZED'],
    ['/voters/me/change-password', 'INVALID_PASSWORD'],
  ])('a 401 of %s (%s) is an ordinary error', async (path, code) => {
    const calls = serve({ [path]: [() => json({ code, message: 'x' }, 401)] })
    await expect(apiFetch(path, { method: 'POST', json: {} })).rejects.toMatchObject({ code })
    expect(calls).toEqual([`POST ${path}`])
  })
})
