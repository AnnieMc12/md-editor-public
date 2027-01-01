import {
  ConflictError, RefusedError, conversionNotice, type OpenedFile, type StorageProvider
} from './provider'
import { copyName, decodeText, encodeText, PLAIN, type TextFormat } from './text'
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

// Same origin as Nextcloud's own website, so the browser adds the website's
// session cookie. Nextcloud can refuse a request that has a session but no
// CSRF token, however good its app password is, and that looks exactly like a
// wrong password. So a 401 gets a second try without the cookie.
async function dav(url: string, init: RequestInit): Promise<Response> {
  const res = await fetch(url, init)
  return res.status === 401 ? fetch(url, { ...init, credentials: 'omit' }) : res
}

// Trying again by itself won't help with these, and repeating a bad password
// gets the address throttled.
const REFUSED = new Set([400, 401, 403, 404, 405, 409, 413, 507])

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
  private format: TextFormat = PLAIN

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
    const res = await dav(url, {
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
      const res = await this.get(cfg, filePath)
      if (!res.ok) throw new Error(`Could not open ${choice.name} (HTTP ${res.status})`)
      return this.adopt(cfg, filePath, res)
    }
  }

  private get(cfg: DavConfig, filePath: string): Promise<Response> {
    return dav(this.fileUrl(cfg, filePath), { ...FILE_GET, headers: this.headers(cfg) })
  }

  // The headers arrive before the text does, and a connection can drop in
  // between. Nothing is adopted until the text is in hand: a file that is
  // "open" while the editor is still empty would have the emptiness autosaved
  // over it, and a fresh ETag would wave that through.
  private async adopt(cfg: DavConfig, filePath: string, res: Response): Promise<OpenedFile> {
    const { text, format, convertedFrom } = decodeText(await res.arrayBuffer())
    this.currentPath = filePath
    this.cfg = cfg
    this.etag = cleanEtag(res.headers.get('ETag'))
    this.format = format
    localStorage.setItem(LAST_KEY, filePath)
    const lm = res.headers.get('Last-Modified')
    return {
      name: filePath.split('/').pop()!,
      text,
      lastModified: lm ? Date.parse(lm) : null,
      key: this.fileKeyFor(filePath),
      notice: conversionNotice(convertedFrom)
    }
  }

  async reload(): Promise<OpenedFile> {
    if (!this.currentPath || !this.cfg) throw new Error('no file open')
    const res = await this.get(this.cfg, this.currentPath)
    if (!res.ok) throw new Error(`Could not open the file (HTTP ${res.status})`)
    return this.adopt(this.cfg, this.currentPath, res)
  }

  async saveCopy(text: string): Promise<string | null> {
    if (!this.currentPath || !this.cfg) throw new Error('no file open')
    const slash = this.currentPath.lastIndexOf('/') + 1
    for (let n = 1; n < 100; n++) {
      const name = copyName(this.currentPath.slice(slash), n)
      const res = await dav(this.fileUrl(this.cfg, this.currentPath.slice(0, slash) + name), {
        method: 'PUT',
        headers: this.headers(this.cfg, { 'If-None-Match': '*', 'Content-Type': 'text/markdown' }),
        body: encodeText(text, this.format)
      })
      if (res.status === 412) continue // that name is taken
      if (!res.ok) throw new Error(`Could not save a copy (HTTP ${res.status})`)
      return name
    }
    throw new Error('Could not find a free name for the copy.')
  }

  async create(): Promise<OpenedFile | null> {
    const cfg = this.ensureConfigured()
    const sub = localStorage.getItem(SUB_KEY) ?? ''
    let name = await this.ui.promptName(sub)
    if (!name) return null
    if (!isTextFile(name)) name += '.md'
    const filePath = sub ? `${sub}/${name}` : name
    const res = await dav(this.fileUrl(cfg, filePath), {
      method: 'PUT',
      headers: this.headers(cfg, { 'If-None-Match': '*', 'Content-Type': 'text/markdown' }),
      body: ''
    })
    if (res.status === 412) throw new Error(`${name} already exists`)
    if (!res.ok) throw new Error(`Could not create ${name} (HTTP ${res.status})`)
    this.currentPath = filePath
    this.cfg = cfg
    this.format = PLAIN
    localStorage.setItem(LAST_KEY, filePath)
    this.etag = cleanEtag(res.headers.get('OC-ETag') ?? res.headers.get('ETag'))
    return { name, text: '', lastModified: Date.now(), key: this.fileKeyFor(filePath) }
  }

  async save(text: string, overwrite = false): Promise<void> {
    if (!this.currentPath || !this.cfg) throw new Error('no file open')
    const cfg = this.cfg
    const extra: Record<string, string> = { 'Content-Type': 'text/markdown' }
    if (this.etag && !overwrite) extra['If-Match'] = this.etag
    const res = await dav(this.fileUrl(cfg, this.currentPath), {
      method: 'PUT', headers: this.headers(cfg, extra), body: encodeText(text, this.format)
    })
    // Realistically an edit from another device.
    if (res.status === 412) throw new ConflictError('The file changed on the server since it was opened here.')
    if (!res.ok) {
      const message = `Save failed (HTTP ${res.status})`
      throw REFUSED.has(res.status) ? new RefusedError(message) : new Error(message)
    }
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
      const res = await dav(this.fileUrl(cfg, from), {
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
    const res = await this.get(cfg, filePath)
    if (!res.ok) {
      if (res.status === 404) localStorage.removeItem(LAST_KEY) // moved or deleted
      return null
    }
    return this.adopt(cfg, filePath, res)
  }

  private fileKeyFor(filePath: string): string {
    // Normalized snapshot values: a raw-settings key would silently detach
    // existing drafts when e.g. "Notes" is retyped as "/Notes/".
    const cfg = this.cfg!
    return `dav:${cfg.base}/${cfg.folder}/${filePath}`
  }
}
