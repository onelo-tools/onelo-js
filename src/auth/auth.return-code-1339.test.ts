// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { OneloAuth } from './auth'
import { TOKEN_KEYS } from '../core/storage'

/**
 * #1339 (ADR-0046): a success page sends the buyer back to the app with a
 * one-time `onelo_return_code`. The SDK strips it from the address bar before
 * anything else, exchanges it at `hosted-callback` (no PKCE verifier), signs
 * the buyer in and reports the purchase. A failed exchange leaves the visitor
 * signed out, uncovered and where they are. An existing session wins.
 */

const API = 'https://backend.test'
const KEY = 'onelo_pk_live_x'

let callbackStatus = 200
let hrefAtExchange: string | null = null
let fetchMock: Mock<[string, RequestInit?], Promise<unknown>>

const callbackCalls = () =>
  fetchMock.mock.calls.filter(([url]) => String(url).includes('/api/sdk/auth/hosted-callback'))

beforeEach(() => {
  document.documentElement.replaceChild(document.createElement('body'), document.body)
  window.sessionStorage.clear()
  const store = new Map<string, string>()
  const ls = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v) },
    removeItem: (k: string) => { store.delete(k) },
    clear: () => store.clear(),
  }
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: ls })
  Object.defineProperty(window, 'localStorage', { configurable: true, value: ls })
  callbackStatus = 200
  hrefAtExchange = null
  fetchMock = vi.fn(async (url: string, _init?: RequestInit): Promise<unknown> => {
    if (String(url).includes('/api/sdk/config')) {
      return { status: 200, ok: true, json: async () => ({ supabase_url: 'https://x.supabase.co', supabase_anon_key: 'anon', tenant_id: 't1', app_name: 'Acme' }) }
    }
    if (String(url).includes('/api/sdk/auth/hosted-callback')) {
      hrefAtExchange = window.location.href
      if (callbackStatus !== 200) {
        return { status: callbackStatus, ok: false, json: async () => ({ detail: 'invalid_code' }) }
      }
      return {
        status: 200, ok: true,
        json: async () => ({ access_token: 'at', refresh_token: 'rt', expires_in: 86400, user: { id: 'u1', email: 'buyer@b.test' } }),
      }
    }
    return { status: 404, ok: false, json: async () => ({}) }
  })
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)
  window.history.replaceState({}, '', '/app?x=1&onelo_return_code=rc_1#top')
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const cover = () => document.getElementById('onelo-handed-over')

describe('return code from a success page (#1339)', () => {
  it('signs the buyer in, reports the purchase and keeps the other query and hash', async () => {
    const auth = new OneloAuth({ apiUrl: API, publishableKey: KEY })
    const onPlanChange = vi.fn()
    auth.setPlanChangeHandler(onPlanChange)
    await auth.whenReady()

    const session = await auth.getSession()
    expect(session?.user.email).toBe('buyer@b.test')
    expect(localStorage.getItem(TOKEN_KEYS.ACCESS_TOKEN)).toBe('at')
    expect(onPlanChange).toHaveBeenCalledTimes(1)
    expect(onPlanChange).toHaveBeenCalledWith({ kind: 'purchase' })
    expect(window.location.pathname).toBe('/app')
    expect(window.location.search).toBe('?x=1')
    expect(window.location.hash).toBe('#top')
    expect(cover()).toBeNull()
  })

  it('strips the code before the exchange and sends {publishableKey, code} without a verifier', async () => {
    const auth = new OneloAuth({ apiUrl: API, publishableKey: KEY })
    await auth.whenReady()

    expect(callbackCalls()).toHaveLength(1)
    expect(hrefAtExchange).not.toBeNull()
    expect(hrefAtExchange).not.toContain('onelo_return_code')
    const body = JSON.parse(String((callbackCalls()[0][1]!).body))
    expect(body).toEqual({ publishableKey: KEY, code: 'rc_1' })
    expect(body).not.toHaveProperty('code_verifier')
  })

  it('first tick: the page is covered and the code is already gone from the URL', async () => {
    const auth = new OneloAuth({ apiUrl: API, publishableKey: KEY })
    expect(cover()).toBeTruthy()
    expect(window.location.href).not.toContain('onelo_return_code')
    await auth.whenReady()
  })

  it('a refused exchange: signed out, uncovered, no redirect, exactly one attempt', async () => {
    callbackStatus = 401
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const onPlanChange = vi.fn()
    const auth = new OneloAuth({ apiUrl: API, publishableKey: KEY })
    auth.setPlanChangeHandler(onPlanChange)
    await auth.whenReady()

    expect(await auth.getSession()).toBeNull()
    expect(cover()).toBeNull()
    expect(window.location.pathname).toBe('/app')
    expect(window.location.search).toBe('?x=1')
    expect(window.location.href).not.toContain('onelo_return_code')
    expect(onPlanChange).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalled()
    expect(callbackCalls()).toHaveLength(1)

    expect(await auth.completeFromUrl()).toBeNull()
    expect(callbackCalls()).toHaveLength(1)
  })

  it('an existing session wins: no exchange, the code is stripped, the cover goes', async () => {
    localStorage.setItem(TOKEN_KEYS.ACCESS_TOKEN, 'old_at')
    localStorage.setItem(TOKEN_KEYS.REFRESH_TOKEN, 'old_rt')
    localStorage.setItem(TOKEN_KEYS.EXPIRES_AT, String(Math.floor(Date.now() / 1000) + 86400))
    localStorage.setItem(TOKEN_KEYS.USER_JSON, JSON.stringify({ id: 'u0', email: 'owner@b.test' }))
    const onPlanChange = vi.fn()
    const auth = new OneloAuth({ apiUrl: API, publishableKey: KEY })
    auth.setPlanChangeHandler(onPlanChange)
    await auth.whenReady()

    expect(callbackCalls()).toHaveLength(0)
    expect(window.location.href).not.toContain('onelo_return_code')
    expect(localStorage.getItem(TOKEN_KEYS.ACCESS_TOKEN)).toBe('old_at')
    expect((await auth.getSession())?.user.email).toBe('owner@b.test')
    expect(onPlanChange).not.toHaveBeenCalled()
    expect(cover()).toBeNull()
  })
})
