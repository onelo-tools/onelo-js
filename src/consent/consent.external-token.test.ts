// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// The token store every Module reads, in memory: shared by auth and the gate
// exactly as localStorage is (pattern of auth.external-token.test.ts).
const store: Record<string, string> = {}
vi.mock('../core/storage', () => ({
  TokenStorage: vi.fn().mockImplementation(() => ({
    get: vi.fn(async (k: string) => store[k] ?? null),
    set: vi.fn(async (k: string, v: string) => { store[k] = v }),
    delete: vi.fn(async (k: string) => { delete store[k] }),
    clear: vi.fn(async () => { for (const k of Object.keys(store)) delete store[k] }),
  })),
  TOKEN_KEYS: {
    ACCESS_TOKEN: 'onelo_access_token',
    REFRESH_TOKEN: 'onelo_refresh_token',
    EXPIRES_AT: 'onelo_expires_at',
    USER_JSON: 'onelo_user',
  },
}))

import { Onelo } from '../onelo'

// #881: the re-consent gate on an App that keeps its own sign-in (Supabase,
// Clerk, Firebase, OIDC) through useExternalToken(). Nothing inside the SDK is
// stubbed: the real Onelo wires auth → consent, and only the network answers
// (fetch) are fixtures — the exchange door's answer as built in #796 and the
// Consent Module's /required and /accept.

const API = 'https://api.x'
const EXCHANGE_URL = `${API}/api/sdk/auth/exchange`
const REQUIRED_URL = `${API}/v1/sdk/consent/required`
const ACCEPT_URL = `${API}/v1/sdk/consent/accept`

const TERMS_V2 = {
  doc_type: 'terms', scope: 'app', version_id: 'ver-terms-2', version: '2',
  enforcement: 'block', blocking: true, material: true,
  url: 'https://app/legal/terms', consent_url: 'https://app/legal/terms?gate=1',
}

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown }
let calls: Call[] = []
let minted = 0
let required: unknown[] = []

const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
  const url = String(input)
  calls.push({
    url,
    method: init?.method ?? 'GET',
    headers: (init?.headers as Record<string, string> | undefined) ?? {},
    body: init?.body ? JSON.parse(String(init.body)) : undefined,
  })
  const answer = (status: number, json: unknown) => ({
    ok: status >= 200 && status < 300, status,
    json: async () => json, text: async () => JSON.stringify(json),
    headers: new Headers({ 'content-type': 'application/json' }),
  })
  if (url === EXCHANGE_URL) {
    return answer(200, {
      session: { access_token: `AT${++minted}`, token_type: 'bearer', expires_in: 1800 },
      user: { id: 'u1', email: 'ada@example.com', entitlement: 'none', allowed_in: true, email_verified: true },
    })
  }
  if (url.startsWith(REQUIRED_URL)) return answer(200, { required })
  if (url === ACCEPT_URL) {
    required = []
    return answer(200, { id: 'consent-1', action: 'accept', idempotent: false })
  }
  return answer(200, {})
})

const exchanges = () => calls.filter((c) => c.url === EXCHANGE_URL)
const requiredCalls = () => calls.filter((c) => c.url.startsWith(REQUIRED_URL))
const gate = () => document.querySelector('[data-onelo-consent-gate]')
const button = (label: RegExp) =>
  Array.from(document.querySelectorAll<HTMLButtonElement>('[data-onelo-consent-gate] button'))
    .find((b) => label.test(b.textContent ?? '')) as HTMLButtonElement
const supabase = { getToken: vi.fn(async () => 'supabase-access-token') }

let onelo: Onelo

beforeEach(() => {
  calls = []
  minted = 0
  required = [TERMS_V2]
  supabase.getToken.mockClear()
  fetchMock.mockClear()
  for (const k of Object.keys(store)) delete store[k]
  document.body.innerHTML = '<main id="app"></main>'
  document.body.style.overflow = ''
  vi.stubGlobal('fetch', fetchMock)
  onelo = new Onelo({ publishableKey: 'onelo_pk_test_x', apiUrl: API })
})

afterEach(() => {
  onelo.destroy()
  vi.unstubAllGlobals()
})

async function signInWithProvider(): Promise<void> {
  const session = await onelo.auth.useExternalToken(supabase.getToken)
  expect(session?.accessToken).toBe('AT1')
  await vi.waitFor(() => expect(gate()).not.toBeNull())
}

describe('Consent gate on an App using its own sign-in (#881)', () => {
  it('a blocking Terms version shows the gate after the exchange, asked with the exchanged token', async () => {
    await signInWithProvider()

    expect(exchanges()).toHaveLength(1)
    expect(exchanges()[0].body).toEqual({ publishableKey: 'onelo_pk_test_x', token: 'supabase-access-token' })
    expect(requiredCalls().length).toBeGreaterThan(0)
    for (const c of requiredCalls()) {
      expect(c.headers['Authorization']).toBe('Bearer AT1')
      expect(c.headers['X-Publishable-Key']).toBe('onelo_pk_test_x')
    }
    // The hard block: the App behind is unreachable.
    expect(document.getElementById('app')?.hasAttribute('inert')).toBe(true)
    expect(document.body.style.overflow).toBe('hidden')
  })

  it('Sign out ends the external session and no exchange follows until useExternalToken() again', async () => {
    await signInWithProvider()

    button(/sign out/i).click()
    await vi.waitFor(() => expect(gate()).toBeNull())
    await vi.waitFor(async () => expect(await onelo.auth.getSession()).toBeNull())

    // A renewal (timer, a read, another Module) stays signed out without asking
    // the provider or the door.
    expect(await onelo.auth.refreshSession()).toBeNull()
    expect(await onelo.auth.getSession()).toBeNull()
    expect(exchanges()).toHaveLength(1)
    expect(supabase.getToken).toHaveBeenCalledTimes(1)

    // Only the Onelo session ended (ADR-0032): the provider's user is still
    // signed in there, so the App's next useExternalToken() exchanges again
    // and the gate, still owed, comes back.
    const again = await onelo.auth.useExternalToken(supabase.getToken)
    expect(again?.accessToken).toBe('AT2')
    expect(exchanges()).toHaveLength(2)
    await vi.waitFor(() => expect(gate()).not.toBeNull())
  })

  it('Accept records the acceptance with the exchanged token and closes the gate', async () => {
    await signInWithProvider()

    button(/accept/i).click()
    await vi.waitFor(() => expect(gate()).toBeNull())

    const accepts = calls.filter((c) => c.url === ACCEPT_URL)
    expect(accepts).toHaveLength(1)
    expect(accepts[0].body).toEqual({ document_version_id: 'ver-terms-2' })
    expect(accepts[0].headers['Authorization']).toBe('Bearer AT1')
    expect(document.getElementById('app')?.hasAttribute('inert')).toBe(false)
    expect(document.body.style.overflow).toBe('')
    expect((await onelo.auth.getSession())?.accessToken).toBe('AT1')
  })
})
