import type { OpenedFile, StorageProvider } from './provider'
import type { Settings } from '../settings'

export interface DavEntry {
  name: string
  dir: boolean
}

export interface WebdavUi {
  // Returns a picked entry, 'up' to go up one level, or null to cancel.
  pickEntry(subPath: string, entries: DavEntry[], atRoot: boolean): Promise<DavEntry | 'up' | null>
  promptName(subPath: string): Promise<string | null>
  // Asks for a new name, prefilled with `value`; `error` says why the
  // previous attempt was refused ('' on the first ask).
  promptRename(filePath: string, value: string, error: string): Promise<string | null>
}

interface DavConfig {
  base: string // '' = same origin
  user: string
  password: string
  folder: string
}

const SUB_KEY = 'md-editor-dav-subpath'
const LAST_KEY = 'md-editor-dav-lastfile'

// File GETs must bypass the browser's HTTP cache. Nextcloud sends no
// Cache-Control on DAV GETs, so Chrome treats the copy as fresh for 10% of
// the file's age — and the If-Match on save() makes Chrome skip the cache for
// the PUT entirely (net/http/http_cache_util.cc: "if-match" is a pass-through
// header), so our own saves never invalidate that copy. Reopening within the
// window then showed pre-edit text with a stale ETag: 412 → "overwrite?".
const FILE_GET: RequestInit = { cache: 'no-store' }

// Apache's mod_deflate appends "-gzip" inside ETags on compressed responses;
// left in place, If-Match would fail on every save behind such a proxy.
function cleanEtag(value: string | null): string | null {
  return value ? value.replace('-gzip', '') : value
}

// btoa alone throws on non-Latin1 input; encode UTF-8 first (RFC 7617).
function basicAuth(user: string, password: string): string {
  const bytes = new TextEncoder().encode(`${user}:${password}`)
  return 'Basic ' + btoa(String.fromCharCode(...bytes))
}

const PROPFIND_BODY =
  '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>'

function configFrom(s: Settings): DavConfig {
  let base = s.davServer.replace(/\/+$/, '')
  // A bare hostname would resolve as a relative URL under /editor/ — 404s
  // with no hint why. ('' stays '': same-origin.)
  if (base && !/^https?:\/\//i.test(base)) base = 'https://' + base
  return {
    base,
    user: s.davUser,
    password: s.davPassword,
    folder: s.davFolder.replace(/^\/+|\/+$/g, '')
  }
}

function encodePath(path: string): string {
  return path.split('/').filter(Boolean).map(encodeURIComponent).join('/')
}

function isTextFile(name: string): boolean {
  return /\.(md|markdown|txt)$/i.test(name)
}

export class WebdavProvider implements StorageProvider {
  // Path of the open file relative to the configured root folder, e.g. "sub/notes.md"
  private currentPath: string | null = null
  private etag: string | null = null
  // Config snapshotted when the file was opened. save() and fileKey() must
  // use this, not live settings: editing the folder/server in Settings
  // mid-session must not redirect autosaves of the already-open file.
  private cfg: DavConfig | null = null

  constructor(private getSettings: () => Settings, private ui: WebdavUi) {}

  private dirUrl(cfg: DavConfig, subPath: string): string {
    const path = encodePath(`${cfg.folder}/${subPath}`)
    return `${cfg.base}/remote.php/dav/files/${encodeURIComponent(cfg.user)}/${path}`
  }

  private fileUrl(cfg: DavConfig, filePath: string): string {
    return this.dirUrl(cfg, filePath)
  }

  private headers(cfg: DavConfig, extra: Record<string, string> = {}): HeadersInit {
    return { Authorization: basicAuth(cfg.user, cfg.password), ...extra }
  }

  private ensureConfigured(): DavConfig {
    const cfg = configFrom(this.getSettings())
    if (!cfg.user || !cfg.password) {
      throw new Error('Nextcloud is not configured — open Settings and fill in the server details.')
    }
    return cfg
  }

  private async listDir(cfg: DavConfig, subPath: string): Promise<DavEntry[]> {
    const url = this.dirUrl(cfg, subPath)
    const res = await fetch(url, {
      method: 'PROPFIND',
      headers: this.headers(cfg, { Depth: '1', 'Content-Type': 'application/xml' }),
      body: PROPFIND_BODY
    })
    if (!res.ok) {
      // A bare status code is useless on a phone. The two statuses that
      // actually happen here are misconfiguration, so say which field to fix:
      // 404 is nearly always a folder (or user) that doesn't exist — both are
      // path segments, and both are case-sensitive.
      const where = subPath ? `${cfg.folder}/${subPath}` : cfg.folder
      if (res.status === 404) {
        throw new Error(
          `Folder “${where}” not found on Nextcloud (HTTP 404) — check Folder and ` +
          `Username in ⚙ Settings → Nextcloud. Both are case-sensitive.`
        )
      }
      if (res.status === 401) {
        throw new Error(
          'Nextcloud rejected the login (HTTP 401) — check Username and App password ' +
          'in ⚙ Settings → Nextcloud.'
        )
      }
      throw new Error(`Nextcloud list failed (HTTP ${res.status})`)
    }
    const xml = new DOMParser().parseFromString(await res.text(), 'application/xml')
    const selfPath = decodeURIComponent(new URL(url, location.origin).pathname).replace(/\/+$/, '')
    const entries: DavEntry[] = []
    for (const resp of Array.from(xml.getElementsByTagNameNS('DAV:', 'response'))) {
      const hrefEl = resp.getElementsByTagNameNS('DAV:', 'href')[0]
      if (!hrefEl?.textContent) continue
      const path = decodeURIComponent(new URL(hrefEl.textContent, location.origin).pathname).replace(/\/+$/, '')
      if (path === selfPath) continue
      const name = path.split('/').pop()!
      if (name.startsWith('.')) continue
      const dir = resp.getElementsByTagNameNS('DAV:', 'collection').length > 0
      if (dir || isTextFile(name)) entries.push({ name, dir })
    }
    return entries.sort((a, b) => (Number(b.dir) - Number(a.dir)) || a.name.localeCompare(b.name))
  }

  async open(): Promise<OpenedFile | null> {
    const cfg = this.ensureConfigured()
    let sub = localStorage.getItem(SUB_KEY) ?? ''
    for (;;) {
      let entries: DavEntry[]
      try {
        entries = await this.listDir(cfg, sub)
      } catch (err) {
        if (sub) { sub = ''; continue } // remembered subfolder may be gone
        throw err
      }
      const choice = await this.ui.pickEntry(sub, entries, sub === '')
      if (choice === null) return null
      if (choice === 'up') {
        sub = sub.split('/').slice(0, -1).join('/')
        continue
      }
      if (choice.dir) {
        sub = sub ? `${sub}/${choice.name}` : choice.name
        continue
      }
      localStorage.setItem(SUB_KEY, sub)
      const filePath = sub ? `${sub}/${choice.name}` : choice.name
      const res = await fetch(this.fileUrl(cfg, filePath), { ...FILE_GET, headers: this.headers(cfg) })
      if (!res.ok) throw new Error(`Could not open ${choice.name} (HTTP ${res.status})`)
      this.currentPath = filePath
      this.cfg = cfg
      localStorage.setItem(LAST_KEY, filePath)
      this.etag = cleanEtag(res.headers.get('ETag'))
      const lm = res.headers.get('Last-Modified')
      return {
        name: choice.name,
        text: await res.text(),
        lastModified: lm ? Date.parse(lm) : null,
        key: this.fileKeyFor(filePath)
      }
    }
  }

  async create(): Promise<OpenedFile | null> {
    const cfg = this.ensureConfigured()
    const sub = localStorage.getItem(SUB_KEY) ?? ''
    let name = await this.ui.promptName(sub)
    if (!name) return null
    if (!isTextFile(name)) name += '.md'
    const filePath = sub ? `${sub}/${name}` : name
    const res = await fetch(this.fileUrl(cfg, filePath), {
      method: 'PUT',
      headers: this.headers(cfg, { 'If-None-Match': '*', 'Content-Type': 'text/markdown' }),
      body: ''
    })
    if (res.status === 412) throw new Error(`${name} already exists`)
    if (!res.ok) throw new Error(`Could not create ${name} (HTTP ${res.status})`)
    this.currentPath = filePath
    this.cfg = cfg
    localStorage.setItem(LAST_KEY, filePath)
    this.etag = cleanEtag(res.headers.get('OC-ETag') ?? res.headers.get('ETag'))
    return { name, text: '', lastModified: Date.now(), key: this.fileKeyFor(filePath) }
  }

  async save(text: string): Promise<void> {
    if (!this.currentPath || !this.cfg) throw new Error('no file open')
    const cfg = this.cfg
    const extra: Record<string, string> = { 'Content-Type': 'text/markdown' }
    if (this.etag) extra['If-Match'] = this.etag
    let res = await fetch(this.fileUrl(cfg, this.currentPath), {
      method: 'PUT', headers: this.headers(cfg, extra), body: text
    })
    if (res.status === 412) {
      // File changed on the server since it was read here — realistically an
      // edit from another device; ask before clobbering. Never ask from a
      // hidden tab (the browser suppresses the dialog and auto-answers).
      if (document.hidden) {
        throw new Error('file changed on the server — draft kept locally')
      }
      if (!confirm('The file changed on the server since it was opened here. Overwrite with this version?')) {
        throw new Error('save cancelled — reopen the file to load the server version')
      }
      res = await fetch(this.fileUrl(cfg, this.currentPath), {
        method: 'PUT', headers: this.headers(cfg, { 'Content-Type': 'text/markdown' }), body: text
      })
    }
    if (!res.ok) throw new Error(`Save failed (HTTP ${res.status})`)
    this.etag = cleanEtag(res.headers.get('OC-ETag') ?? res.headers.get('ETag'))
  }

  async rename(): Promise<string | null> {
    if (!this.currentPath || !this.cfg) throw new Error('no file open')
    const cfg = this.cfg
    const from = this.currentPath
    const dir = from.slice(0, from.lastIndexOf('/') + 1) // '' or 'sub/'
    const oldName = from.slice(dir.length)
    const shown = cfg.folder ? `${cfg.folder}/${from}` : from
    let value = oldName
    let error = ''
    for (;;) {
      const typed = await this.ui.promptRename(shown, value, error)
      if (typed === null) return null
      value = typed
      let name = typed.trim()
      // Slashes would move the file into another folder; the rest are
      // illegal on Windows, where the Nextcloud data directory lives.
      if (/[\\/:*?"<>|]/.test(name)) {
        error = 'A name can’t contain \\ / : * ? " < > |'
        continue
      }
      if (name.startsWith('.')) {
        error = 'A name starting with a dot would be hidden from Open.'
        continue
      }
      if (!isTextFile(name)) name += '.md'
      if (name === oldName) return null
      const to = dir + name
      const res = await fetch(this.fileUrl(cfg, from), {
        method: 'MOVE',
        headers: this.headers(cfg, {
          Destination: new URL(this.fileUrl(cfg, to), location.href).href,
          // The default (T) would silently replace a file already using the name.
          Overwrite: 'F'
        })
      })
      if (res.status === 412) {
        error = `${name} already exists.`
        continue
      }
      if (res.status === 403) {
        error = `Nextcloud refused the name ${name}.`
        continue
      }
      if (res.status === 404) {
        throw new Error(`${oldName} is no longer on the server — it was moved or deleted elsewhere.`)
      }
      if (!res.ok) throw new Error(`Could not rename ${oldName} (HTTP ${res.status})`)
      this.currentPath = to
      localStorage.setItem(LAST_KEY, to)
      // this.etag stays: Nextcloud moves the file's cache entry as-is, so the
      // ETag survives a rename (only the parent folders' change). Keeping it
      // means an edit from another device is still caught on the next save.
      return name
    }
  }

  hasFile(): boolean { return this.currentPath !== null }
  fileKey(): string | null { return this.currentPath ? this.fileKeyFor(this.currentPath) : null }

  async lastFileLabel(): Promise<string | null> {
    const s = this.getSettings()
    if (!s.davUser || !s.davPassword) return null
    return localStorage.getItem(LAST_KEY)?.split('/').pop() ?? null
  }

  async reopenLast(): Promise<OpenedFile | null> {
    const cfg = configFrom(this.getSettings())
    if (!cfg.user || !cfg.password) return null
    const filePath = localStorage.getItem(LAST_KEY)
    if (!filePath) return null
    const res = await fetch(this.fileUrl(cfg, filePath), { ...FILE_GET, headers: this.headers(cfg) })
    if (!res.ok) {
      if (res.status === 404) localStorage.removeItem(LAST_KEY) // moved or deleted
      return null
    }
    this.currentPath = filePath
    this.cfg = cfg
    this.etag = cleanEtag(res.headers.get('ETag'))
    const lm = res.headers.get('Last-Modified')
    return {
      name: filePath.split('/').pop()!,
      text: await res.text(),
      lastModified: lm ? Date.parse(lm) : null,
      key: this.fileKeyFor(filePath)
    }
  }

  private fileKeyFor(filePath: string): string {
    // Normalized snapshot values: a raw-settings key would silently detach
    // existing drafts when e.g. "Notes" is retyped as "/Notes/".
    const cfg = this.cfg!
    return `dav:${cfg.base}/${cfg.folder}/${filePath}`
  }
}
