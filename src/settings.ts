// Per-device settings, persisted in localStorage.

export type StorageMode = 'auto' | 'local' | 'nextcloud'

export interface Settings {
  fontSizePt: number
  lineHeight: number
  indentCm: number
  measureCm: number
  // Height of a blank separator line, in em of the editor font. Zero looked
  // manuscript-pure but made paragraph breaks indistinguishable from wraps.
  paraGapEm: number
  storageMode: StorageMode
  // WebDAV (phone path) — server '' means same origin as the PWA.
  davServer: string
  davUser: string
  davPassword: string
  davFolder: string
}

const KEY = 'md-editor-settings'

function isMobile(): boolean {
  return matchMedia('(pointer: coarse)').matches
}

export function defaultSettings(): Settings {
  return {
    fontSizePt: isMobile() ? 12 : 14,
    // Word-processor "single" spacing comes from font metrics (~1.15 for
    // Times), not a literal 1.0 — CSS 1.0 clips descenders into ascenders.
    lineHeight: 1.15,
    indentCm: 1.27,
    measureCm: 16,
    paraGapEm: 0.5,
    storageMode: 'auto',
    davServer: '',
    davUser: '',
    davPassword: '',
    // Where the writing actually lives. A default of 'Notes' cost a
    // reinstall's worth of confusion: the folder didn't exist, and the only
    // symptom was a bare HTTP 404 on Open.
    davFolder: 'Documents'
  }
}

export function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return defaultSettings()
    const stored = JSON.parse(raw)
    // v1 settings were saved with the old 1.0 default; that value was never a
    // deliberate choice, so migrate it to the corrected single-spacing value.
    if (!stored.v && stored.lineHeight === 1) stored.lineHeight = 1.15
    return { ...defaultSettings(), ...stored }
  } catch {
    return defaultSettings()
  }
}

export function saveSettings(s: Settings): void {
  localStorage.setItem(KEY, JSON.stringify({ ...s, v: 2 }))
}

export function applySettings(s: Settings): void {
  const r = document.documentElement.style
  r.setProperty('--font-size', `${s.fontSizePt}pt`)
  r.setProperty('--line-height', String(s.lineHeight))
  r.setProperty('--indent', `${s.indentCm}cm`)
  r.setProperty('--measure', `${s.measureCm}cm`)
  r.setProperty('--para-gap', `${s.paraGapEm}em`)
}
