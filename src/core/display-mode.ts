/**
 * Whether the page runs as an installed app (#1580): a PWA in standalone
 * display mode (`matchMedia('(display-mode: standalone)')`, Web App Manifest
 * `display`) or an iOS home-screen app (Safari's non-standard
 * `navigator.standalone`). There a popup opens outside the app and cannot
 * report back, so sign-in goes by redirect and return instead.
 *
 * False wherever either API is missing (SSR, jsdom, older browsers).
 */
export function isStandaloneDisplay(): boolean {
  try {
    if (
      typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(display-mode: standalone)')?.matches === true
    ) return true
  } catch { /* a host without media queries is not standalone */ }
  try {
    return typeof navigator !== 'undefined'
      && (navigator as Navigator & { standalone?: boolean }).standalone === true
  } catch {
    return false
  }
}
