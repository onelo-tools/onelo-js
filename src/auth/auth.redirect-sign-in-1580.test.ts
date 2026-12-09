// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { generateCodeChallenge } from '@onelo/core'

// What matters here is what the SDK asks the backend for, what it keeps and how
// it presents the hosted page; the modal itself only reports "cancelled" and
// records what it was asked to open (and what storage held at that moment).
const opened: Array<{ url: string; mode: string; keptVerifier: string | null }> = []
vi.mock('./auth-modal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./auth-modal')>()),
  AuthModal: class {
    static discardParkedPopup = vi.fn()
    open = vi.fn(async (url: string, mode: string) => {
      opened.push({ url, mode, keptVerifier: localStorage.getItem('onelo_redirect_sign_in_verifier') })
      return { type: 'cancelled' }
    })
  },
}))

import { OneloAuth } from './auth'
import { TOKEN_KEYS } from '../core/storage'
import { isStandaloneDisplay } from '../core/display-mode'

/**
 * #1580 (part 3/3 of #1577): sign-in by redirect and return, for installed
 * PWAs and the embedded view. `loadAuthView()` sends the page as `return_url`
 * with the flow's PKCE challenge and keeps the verifier in durable storage; the
 * page the provider sends back to carries `onelo_auth_code` (or
 * `onelo_auth_error`), which `initialize()` strips on the first tick and
 * exchanges with the kept verifier.
 */

const API = 'https://backend.test'
const KEY = 'onelo_pk_live_x'
const VERIFIER_KEY = 'onelo_redirect_sign_in_verifier'

let callbackStatus = 200
let hrefAtExchange: string | null = null
let flowAction: 'present' | 'authorized' = 'present'
let fetchMock: Mock<[string, RequestInit?], Promise<unknown>>

const callbackCalls = () =>
  fetchMock.mock.calls.filter(([url]) => String(url).includes('/api/sdk/auth/hosted-callback'))
const flowInitUrls = () =>
  fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('/api/sdk/flow/init'))
const cover = () => document.getElementById('onelo-handed-over')

function stubDisplay({ standalone = false, iosStandalone }: { standalone?: boolean; iosStandalone?: boolean } = {}) {
  vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
    matches: standalone && query === '(display-mode: standalone)',
    media: query,
  })))
  Object.defineProperty(window.navigator, 'standalone', { configurable: true, value: iosStandalone })
}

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
  opened.length = 0
  callbackStatus = 200
  hrefAtExchange = null
  flowAction = 'present'
  stubDisplay()
  fetchMock = vi.fn(async (url: string, _init?: RequestInit): Promise<unknown> => {
    if (String(url).includes('/api/sdk/config')) {
      return { status: 200, ok: true, json: async () => ({ supabase_url: 'https://x.supabase.co', supabase_anon_key: 'anon', tenant_id: 't1', app_name: 'Acme' }) }
    }
    if (String(url).includes('/api/sdk/flow/init')) {
      if (flowAction === 'authorized') return { status: 200, ok: true, json: async () => ({ action: 'authorized' }) }
      return { status: 200, ok: true, json: async () => ({ action: 'present', surface: 'sign_in', url: 'https://app.onelo.test/auth/hosted?token=art_1' }) }
    }
    if (String(url).includes('/api/sdk/auth/hosted-callback')) {
      hrefAtExchange = window.location.href
      if (callbackStatus !== 200) {
        return { status: callbackStatus, ok: false, json: async () => ({ detail: 'invalid_code' }) }
      }
      return {
        status: 200, ok: true,
        json: async () => ({ access_token: 'at', refresh_token: 'rt', expires_in: 86400, user: { id: 'u1', email: 'pwa@b.test' } }),
      }
    }
    return { status: 404, ok: false, json: async () => ({}) }
  })
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)
  window.history.replaceState({}, '', '/app?x=1#h')
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  delete (window.navigator as Navigator & { standalone?: boolean }).standalone
})

describe('standalone detection', () => {
  it('a normal tab is not standalone', () => {
    expect(isStandaloneDisplay()).toBe(false)
  })

  it('matchMedia(display-mode: standalone) marks an installed PWA', () => {
    stubDisplay({ standalone: true })
    expect(isStandaloneDisplay()).toBe(true)
  })

  it('iOS navigator.standalone marks a home-screen app', () => {
    stubDisplay({ iosStandalone: true })
    expect(isStandaloneDisplay()).toBe(true)
  })

  it('no matchMedia at all (jsdom, old browsers) is not standalone', () => {
    vi.stubGlobal('matchMedia', undefined)
    expect(isStandaloneDisplay()).toBe(false)
  })
})

describe('return_url sent to /flow/init', () => {
  it('embedded in a normal tab: return_url is this page without onelo_* params, with the challenge', async () => {
    const auth = new OneloAuth({ apiUrl: API, publishableKey: KEY })
    await auth.whenReady()
    // Every one-time parameter Onelo may leave on an address, set after init so
    // none of them is acted on here.
    window.history.replaceState({}, '', '/app?onelo_code=c&x=1&onelo_store_code=s&onelo_gate=g&onelo_link=l'
      + '&onelo_return_code=r&onelo_auth_code=a&onelo_auth_error=e#h')
    await auth.loadAuthView()

    const init = new URL(flowInitUrls()[0])
    expect(init.searchParams.get('return_url')).toBe(`${window.location.origin}/app?x=1#h`)
    expect(init.searchParams.get('code_challenge')).toBeTruthy()
    expect(opened[0].mode).toBe('embedded')
  })

  it('popup in a normal tab: no return_url, the popup opens as before', async () => {
    const auth = new OneloAuth({ apiUrl: API, publishableKey: KEY })
    await auth.whenReady()
    await auth.loadAuthView({ mode: 'popup' })

    expect(new URL(flowInitUrls()[0]).searchParams.has('return_url')).toBe(false)
    expect(opened[0].mode).toBe('popup')
  })

  it('popup in an installed PWA: return_url is sent and the page opens embedded', async () => {
    stubDisplay({ standalone: true })
    const auth = new OneloAuth({ apiUrl: API, publishableKey: KEY })
    await auth.whenReady()
    await auth.loadAuthView({ mode: 'popup' })

    expect(new URL(flowInitUrls()[0]).searchParams.get('return_url')).toBe(`${window.location.origin}/app?x=1#h`)
    expect(opened[0].mode).toBe('embedded')
  })

  it('popup on an iOS home-screen app: return_url is sent and the page opens embedded', async () => {
    stubDisplay({ iosStandalone: true })
    const auth = new OneloAuth({ apiUrl: API, publishableKey: KEY })
    await auth.whenReady()
    await auth.loadAuthView({ mode: 'popup' })

    expect(new URL(flowInitUrls()[0]).searchParams.has('return_url')).toBe(true)
    expect(opened[0].mode).toBe('embedded')
  })

  it('keeps the verifier of the challenge sent to /flow/init before the hosted view opens', async () => {
    const auth = new OneloAuth({ apiUrl: API, publishableKey: KEY })
    await auth.whenReady()
    await auth.loadAuthView()

    const kept = opened[0].keptVerifier
    expect(kept).toBeTruthy()
    const sent = new URL(flowInitUrls()[0]).searchParams.get('code_challenge')
    expect(await generateCodeChallenge(kept!)).toBe(sent)
    expect(localStorage.getItem(TOKEN_KEYS.MAGIC_LINK_VERIFIER)).toBe(kept)
    expect(VERIFIER_KEY).not.toBe(TOKEN_KEYS.MAGIC_LINK_VERIFIER)
  })

  it('popup in a normal tab keeps no redirect verifier', async () => {
    const auth = new OneloAuth({ apiUrl: API, publishableKey: KEY })
    await auth.whenReady()
    await auth.loadAuthView({ mode: 'popup' })

    expect(opened[0].keptVerifier).toBeNull()
  })
})

describe('return with onelo_auth_code', () => {
  beforeEach(() => {
    localStorage.setItem(VERIFIER_KEY, 'kept_verifier')
    window.history.replaceState({ keep: 1 }, '', '/app?x=1&onelo_auth_code=ac_1#h')
  })

  it('first tick: the code is off the address and the page is covered', async () => {
    const auth = new OneloAuth({ apiUrl: API, publishableKey: KEY })
    expect(window.location.search).toBe('?x=1')
    expect(window.location.hash).toBe('#h')
    expect(window.history.state).toEqual({ keep: 1 })
    expect(cover()).toBeTruthy()
    await auth.whenReady()
  })

  it('exchanges the code with the kept verifier, signs in and announces it', async () => {
    const auth = new OneloAuth({ apiUrl: API, publishableKey: KEY })
    const listener = vi.fn()
    auth.onAuthStateChange(listener)
    await auth.whenReady()

    expect(callbackCalls()).toHaveLength(1)
    expect(hrefAtExchange).toBe(`${window.location.origin}/app?x=1#h`)
    const body = JSON.parse(String(callbackCalls()[0][1]!.body))
    expect(body).toEqual({ publishableKey: KEY, code: 'ac_1', code_verifier: 'kept_verifier' })
    expect((await auth.getSession())?.user.email).toBe('pwa@b.test')
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ accessToken: 'at' }))
    expect(cover()).toBeNull()
    expect(localStorage.getItem(VERIFIER_KEY)).toBeNull()
  })

  it('loadAuthView afterwards reports the session the backend authorizes', async () => {
    const auth = new OneloAuth({ apiUrl: API, publishableKey: KEY })
    await auth.whenReady()
    flowAction = 'authorized'
    const session = await auth.loadAuthView()
    expect(session?.user.email).toBe('pwa@b.test')
    const init = fetchMock.mock.calls.find(([url]) => String(url).includes('/api/sdk/flow/init'))!
    expect((init[1]?.headers as Record<string, string>)['Authorization']).toBe('Bearer at')
  })

  it('a reload on the cleaned address does not exchange again', async () => {
    const first = new OneloAuth({ apiUrl: API, publishableKey: KEY })
    await first.whenReady()
    expect(callbackCalls()).toHaveLength(1)

    const second = new OneloAuth({ apiUrl: API, publishableKey: KEY })
    await second.whenReady()
    expect(callbackCalls()).toHaveLength(1)
    expect((await second.getSession())?.user.email).toBe('pwa@b.test')
  })

  it('a refused exchange: init resolves, signed out, uncovered, verifier gone, warned', async () => {
    callbackStatus = 400
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const auth = new OneloAuth({ apiUrl: API, publishableKey: KEY })
    await expect(auth.whenReady()).resolves.toBeUndefined()

    expect(await auth.getSession()).toBeNull()
    expect(cover()).toBeNull()
    expect(localStorage.getItem(VERIFIER_KEY)).toBeNull()
    expect(warn).toHaveBeenCalled()
    expect(window.location.href).not.toContain('onelo_auth_code')
  })

  it('no kept verifier: no exchange is attempted, signed out, uncovered, warned', async () => {
    localStorage.removeItem(VERIFIER_KEY)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const auth = new OneloAuth({ apiUrl: API, publishableKey: KEY })
    await auth.whenReady()

    expect(callbackCalls()).toHaveLength(0)
    expect(await auth.getSession()).toBeNull()
    expect(cover()).toBeNull()
    expect(warn).toHaveBeenCalled()
  })
})

describe('return with onelo_auth_error', () => {
  it('strips the code and the next loadAuthView opens the hosted page with oauth_error, once', async () => {
    localStorage.setItem(VERIFIER_KEY, 'stale_verifier')
    window.history.replaceState({}, '', '/app?x=1&onelo_auth_error=no_account#h')
    const auth = new OneloAuth({ apiUrl: API, publishableKey: KEY })
    expect(window.location.search).toBe('?x=1')
    expect(window.location.hash).toBe('#h')
    await auth.whenReady()
    expect(callbackCalls()).toHaveLength(0)
    expect(cover()).toBeNull()

    await auth.loadAuthView()
    expect(new URL(opened[0].url).searchParams.get('oauth_error')).toBe('no_account')
    // The refused flow's verifier is gone; what is kept now is this flow's.
    expect(opened[0].keptVerifier).not.toBe('stale_verifier')

    await auth.loadAuthView()
    expect(new URL(opened[1].url).searchParams.has('oauth_error')).toBe(false)
  })
})
