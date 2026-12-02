/**
 * #1366: Plan Limits (`limits: {name: int}`) ride on every feature snapshot —
 * /resolve, SSE `connected` / `features_updated` — and are exposed through
 * `getLimit()` / `getLimits()`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OneloFeatures } from './features'

const API = 'https://api.onelo.tools'
const PK = 'onelo_pk_live_limits'

type Body = Record<string, unknown>

function response(body: Body, status = 200): Response {
  return { status, json: async () => body } as unknown as Response
}

async function settle(): Promise<void> {
  for (let i = 0; i < 12; i++) await Promise.resolve()
}

let store: Record<string, string> = {}
let resolveBody: (url: string, init?: RequestInit) => Body = () => ({ features: {} })

function stubGlobals(): void {
  store = {}
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store[key] ?? null,
    setItem: (key: string, value: string) => { store[key] = value },
  })
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (!url.includes('/features/resolve')) return response({ features: {} })
    return response(resolveBody(url, init))
  }))
}

/** A stand-in for the shared event stream: `start()` binds the connection to
 *  the started identity, `emit()` delivers a frame to features' handlers. */
function fakeStream() {
  const handlers: Record<string, (data: Record<string, unknown>) => void> = {}
  let identity: ((i: { userId: string | null; anonymousFallback: boolean } | null) => void) | undefined
  return {
    addParamProvider: () => {},
    onConnectionIdentity: (fn: typeof identity) => { identity = fn },
    on: (name: string, fn: (data: Record<string, unknown>) => void) => { handlers[name] = fn },
    onLifecycleResume: () => {},
    start: (userId: string | null) => identity?.({ userId, anonymousFallback: false }),
    reconnect: () => {},
    emit: (name: string, data: Record<string, unknown>) => handlers[name]?.(data),
  }
}

async function streamed(userId = 'user-1') {
  vi.stubGlobal('EventSource', class {})
  const f = new OneloFeatures(API, PK)
  const s = fakeStream()
  f.attachStream(s as never)
  await f.load(userId)
  return { f, s }
}

describe('OneloFeatures plan limits (#1366)', () => {
  beforeEach(() => {
    stubGlobals()
    resolveBody = () => ({ features: {} })
    vi.spyOn(Math, 'random').mockReturnValue(0.5) // no sampled batch-ping
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('reads limits from a /resolve response', async () => {
    resolveBody = () => ({ config_version: 1, features: {}, limits: { projects: 50 } })
    const f = new OneloFeatures(API, PK)
    await f.load('user-1')
    expect(f.getLimit('projects')).toBe(50)
    expect(f.getLimits()).toEqual({ projects: 50 })
  })

  it('refresh() applies the limits of a fresh /resolve', async () => {
    const f = new OneloFeatures(API, PK)
    await f.load('user-1')
    resolveBody = () => ({ config_version: 2, features: {}, limits: { projects: 50 } })
    await f.refresh(true)
    expect(f.getLimit('projects')).toBe(50)
  })

  it('reads limits from a bound SSE connected frame', async () => {
    const { f, s } = await streamed()
    s.emit('connected', { config_version: 3, features: {}, limits: { projects: 50 } })
    expect(f.getLimit('projects')).toBe(50)
  })

  it('features_updated replaces the limits at once and notifies subscribers', async () => {
    const { f, s } = await streamed()
    s.emit('connected', { config_version: 3, features: {}, limits: { projects: 50 } })
    const listener = vi.fn()
    f.subscribe(listener)
    s.emit('features_updated', { config_version: 4, features: {}, limits: { projects: 100, seats: 3 } })
    expect(f.getLimit('projects')).toBe(100)
    expect(f.getLimit('seats')).toBe(3)
    expect(listener).toHaveBeenCalled()
  })

  it('a snapshot without a limits key keeps the last known map', async () => {
    const { f, s } = await streamed()
    expect(f.getLimits()).toEqual({})
    expect(f.getLimit('x')).toBeUndefined()
    s.emit('connected', { config_version: 3, features: { a: { status: 'enabled' } } })
    expect(f.getLimits()).toEqual({})
    s.emit('features_updated', { config_version: 4, features: {}, limits: { projects: 50 } })
    s.emit('features_updated', { config_version: 5, features: { a: { status: 'enabled' } } })
    expect(f.getLimits()).toEqual({ projects: 50 })
    expect(f.feature('a').isEnabled).toBe(true)
  })

  it('limits: {} clears the map', async () => {
    const { f, s } = await streamed()
    s.emit('connected', { config_version: 3, features: {}, limits: { projects: 50 } })
    s.emit('features_updated', { config_version: 4, features: {}, limits: {} })
    expect(f.getLimits()).toEqual({})
    expect(f.getLimit('projects')).toBeUndefined()
  })

  it('skips non-numeric entries and ignores a non-object limits value', async () => {
    const { f, s } = await streamed()
    s.emit('connected', { config_version: 3, features: {}, limits: { a: '5', b: 2, c: null, d: Number.NaN } })
    expect(f.getLimits()).toEqual({ b: 2 })
    for (const limits of [null, [1, 2], 7, 'x']) {
      s.emit('features_updated', { config_version: 4, features: {}, limits })
      expect(f.getLimits()).toEqual({ b: 2 })
    }
  })

  it('up_to_date leaves the map unchanged', async () => {
    const { f, s } = await streamed()
    s.emit('connected', { config_version: 3, features: {}, limits: { projects: 50 } })
    s.emit('up_to_date', { config_version: 3 })
    expect(f.getLimits()).toEqual({ projects: 50 })
  })

  it('a snapshot from an unbound stream does not touch limits', async () => {
    const { f, s } = await streamed()
    void f.load('user-2') // new generation; the stream has not re-bound yet
    s.emit('connected', { config_version: 3, features: {}, limits: { projects: 50 } })
    expect(f.getLimits()).toEqual({})
    await settle()
  })

  it('clears limits when another user loads or the user signs out', async () => {
    resolveBody = (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Body
      return body['userId'] === 'user-a'
        ? { config_version: 1, features: {}, limits: { projects: 50 } }
        : { config_version: 1, features: {} }
    }
    const f = new OneloFeatures(API, PK)
    await f.load('user-a')
    expect(f.getLimit('projects')).toBe(50)
    await f.load('user-b')
    expect(f.getLimits()).toEqual({})
    expect(f.getLimit('projects')).toBeUndefined()

    await f.load('user-a')
    expect(f.getLimit('projects')).toBe(50)
    await f.load(null)
    expect(f.getLimits()).toEqual({})
    expect(f.getLimit('projects')).toBeUndefined()
  })

  it('invalidateCache() clears limits', async () => {
    resolveBody = () => ({ config_version: 1, features: {}, limits: { projects: 50 } })
    const f = new OneloFeatures(API, PK)
    await f.load('user-1')
    f.invalidateCache()
    expect(f.getLimits()).toEqual({})
  })

  it('restores limits from the persisted cache of the same identity', async () => {
    const f = new OneloFeatures(API, PK)
    const key = (f as unknown as { _cacheKey(id: string): string })._cacheKey('user-a')
    store[key] = JSON.stringify({ configVersion: 4, features: {}, limits: { projects: 50 } })
    vi.stubGlobal('EventSource', class {})
    f.attachStream(fakeStream() as never)
    await f.load('user-a')
    expect(f.getLimits()).toEqual({ projects: 50 })
  })

  it('persists limits with the feature cache of the identity', async () => {
    resolveBody = () => ({ config_version: 1, features: {}, limits: { projects: 50 } })
    const f = new OneloFeatures(API, PK)
    await f.load('user-a')
    const key = (f as unknown as { _cacheKey(id: string): string })._cacheKey('user-a')
    expect(JSON.parse(store[key]).limits).toEqual({ projects: 50 })
  })

  it('an old-format cache without limits restores an empty map', async () => {
    const f = new OneloFeatures(API, PK)
    const key = (f as unknown as { _cacheKey(id: string): string })._cacheKey('user-a')
    store[key] = JSON.stringify({ configVersion: 4, features: { a: 'enabled' } })
    vi.stubGlobal('EventSource', class {})
    f.attachStream(fakeStream() as never)
    await f.load('user-a')
    expect(f.getLimits()).toEqual({})
    expect(f.feature('a').isEnabled).toBe(true)
  })

  it('getLimits() returns a copy', async () => {
    resolveBody = () => ({ config_version: 1, features: {}, limits: { projects: 50 } })
    const f = new OneloFeatures(API, PK)
    await f.load('user-1')
    const copy = f.getLimits()
    copy['projects'] = 1
    copy['seats'] = 9
    expect(f.getLimits()).toEqual({ projects: 50 })
  })

  it('does not return inherited properties as limits', async () => {
    const f = new OneloFeatures(API, PK)
    expect(f.getLimit('toString')).toBeUndefined()
    expect(f.getLimit('__proto__')).toBeUndefined()
  })
})
