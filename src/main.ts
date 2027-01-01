import './style.css'
import { registerSW } from 'virtual:pwa-register'
import { openSearchPanel } from '@codemirror/search'
import { createEditor, setDoc, countWords, undoEdit, undoAvailable } from './editor'
import { loadSettings, saveSettings, applySettings, defaultSettings, type Settings, type StorageMode } from './settings'
import { ConflictError, RefusedError, type StorageProvider, type OpenedFile } from './storage/provider'
import { FsProvider, fsSupported } from './storage/fsaccess'
import { WebdavProvider, type DavEntry } from './storage/webdav'
import { saveDraft, loadDraft, clearDraft, moveDraft, sweepDrafts } from './storage/drafts'

registerSW({ immediate: true })

let settings = loadSettings()
applySettings(settings)

// ---------- overlay helpers ----------

const overlay = document.getElementById('overlay') as HTMLDivElement
const overlayPanel = document.getElementById('overlay-panel') as HTMLDivElement
let closeOverlay: (() => void) | null = null

function showOverlay(content: HTMLElement, onClose?: () => void, refocus = true): void {
  // Settle any overlay already open so its awaiting promise resolves —
  // otherwise e.g. Ctrl+, during the file picker would strand the pick.
  closeOverlay?.()
  overlayPanel.replaceChildren(content)
  overlay.hidden = false
  closeOverlay = () => {
    overlay.hidden = true
    overlayPanel.replaceChildren()
    closeOverlay = null
    onClose?.()
    // refocus=false for the folder picker: focusing the editor between
    // navigation steps pops the Android keyboard over the next listing.
    if (refocus) view.focus()
  }
}

overlay.addEventListener('mousedown', e => {
  if (e.target === overlay) closeOverlay?.()
})
window.addEventListener('keydown', e => {
  if (e.key === 'Escape' && closeOverlay) {
    e.preventDefault()
    closeOverlay()
  }
})

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, children: (Node | string)[] = []
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  Object.assign(node, props)
  node.append(...children)
  return node
}

function pickEntry(subPath: string, entries: DavEntry[], atRoot: boolean): Promise<DavEntry | 'up' | null> {
  return new Promise(resolve => {
    let result: DavEntry | 'up' | null = null
    const items: HTMLLIElement[] = []
    if (!atRoot) {
      items.push(el('li', { className: 'up', onclick: () => { result = 'up'; closeOverlay?.() } }, ['‹ up one level']))
    }
    for (const entry of entries) {
      items.push(el('li', {
        className: entry.dir ? 'dir' : '',
        onclick: () => { result = entry; closeOverlay?.() }
      }, [entry.dir ? entry.name + '/' : entry.name]))
    }
    const here = subPath ? `${settings.davFolder}/${subPath}` : settings.davFolder
    const content = el('div', {}, [
      el('h2', {}, [el('span', {}, ['Open']), el('span', { className: 'panel-path' }, [here])]),
      items.length
        ? el('ul', { className: 'file-list' }, items)
        : el('p', { className: 'overlay-note' }, ['Nothing in this folder yet.'])
    ])
    showOverlay(content, () => resolve(result), false)
  })
}

interface NameOptions {
  value?: string
  error?: string
  action?: string
}

function promptName(title: string, path = '', { value = '', error = '', action = 'Create' }: NameOptions = {}): Promise<string | null> {
  return new Promise(resolve => {
    let result: string | null = null
    const input = el('input', { className: 'wide', placeholder: 'name.md', value })
    const head: (Node | string)[] = [el('span', {}, [title])]
    if (path) head.push(el('span', { className: 'panel-path' }, [path]))
    const form = el('div', {}, [
      el('h2', {}, head),
      el('div', { className: 'field' }, [el('label', {}, ['File name']), input]),
      ...(error ? [el('p', { className: 'overlay-error' }, [error])] : []),
      el('div', { className: 'panel-buttons' }, [
        el('button', { textContent: 'Cancel', onclick: () => closeOverlay?.() }),
        el('button', {
          textContent: action,
          onclick: () => {
            if (input.value.trim()) { result = input.value.trim(); closeOverlay?.() }
          }
        })
      ])
    ])
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter' && input.value.trim()) {
        // Closing refocuses the editor mid-keystroke; without this the Enter
        // lands there and adds a blank line to the document.
        e.preventDefault()
        result = input.value.trim()
        closeOverlay?.()
      }
    })
    showOverlay(form, () => resolve(result))
    input.focus()
    // Select the name but not the extension, as Explorer does: typing then
    // replaces the name and keeps the ".md".
    const dot = value.lastIndexOf('.')
    input.setSelectionRange(0, dot > 0 ? dot : value.length)
  })
}

// ---------- storage provider ----------
// Default is capability detection (File System Access API present → local
// files), overridable per device in Settings — newer Android Chromium exposes
// the API too, but on the phone the right path is Nextcloud.

function makeProvider(): StorageProvider {
  const mode = settings.storageMode
  if (mode === 'local' && !fsSupported()) {
    alert('This browser cannot open local files directly — using Nextcloud instead.')
  }
  const useLocal = fsSupported() && (mode === 'local' || mode === 'auto')
  return useLocal
    ? new FsProvider()
    : new WebdavProvider(() => settings, {
        pickEntry,
        promptName: sub => promptName('New file', sub ? `${settings.davFolder}/${sub}` : settings.davFolder),
        promptRename: (path, value, error) => promptName('Rename', path, { value, error, action: 'Rename' })
      })
}

let provider: StorageProvider = makeProvider()

// ---------- editor + status bar ----------

const wordcountEl = document.getElementById('wordcount')!
const filenameEl = document.getElementById('filename')!
const savestateEl = document.getElementById('savestate')!
const undoBtn = document.getElementById('btn-undo') as HTMLButtonElement

function syncUndo(): void {
  undoBtn.disabled = !undoAvailable(view)
}

let dirty = false

// The brass square before the filename — a glanceable "unsaved" mark that,
// unlike #savestate's text, survives being read at phone size.
function setDirty(value: boolean): void {
  dirty = value
  filenameEl.classList.toggle('dirty', value)
}

let saveTimer: number | undefined
let draftTimer: number | undefined
let saving = false
let savePending = false
let inflightSave: Promise<void> = Promise.resolve()
// Autosave is held while a rename is under way: a save landing on the old
// path after the move would recreate the file under its old name.
let renaming = false
// The file was changed elsewhere and nobody has said what to do about it yet.
// Autosave stays off until they do; the draft keeps what's typed meanwhile.
let conflict = false
// A failed save tries again by itself, waiting longer each time.
const RETRY_MS = [5_000, 15_000, 30_000, 60_000, 120_000]
let failures = 0

let wordTimer: number | undefined

const view = createEditor(document.getElementById('editor')!, v => {
  syncUndo()
  // Debounced: serializing the whole document and regex-counting it on every
  // keystroke gets expensive at manuscript length, especially on the phone.
  clearTimeout(wordTimer)
  wordTimer = window.setTimeout(() => {
    wordcountEl.textContent = `${countWords(view.state.doc.toString())} words`
  }, 250)
  if (provider.hasFile()) {
    setDirty(true)
    if (!conflict) savestateEl.textContent = 'unsaved'
    // Draft safety net on its own short debounce — not per keystroke, since
    // localStorage writes are synchronous.
    clearTimeout(draftTimer)
    draftTimer = window.setTimeout(() => {
      // The file may have been saved or switched since this was scheduled —
      // writing a draft then would leave a stale one that later triggers a
      // spurious recovery prompt.
      if (!dirty) return
      const key = provider.fileKey()
      if (key) saveDraft(key, view.state.doc.toString())
    }, 500)
    clearTimeout(saveTimer)
    saveTimer = window.setTimeout(() => void flush(), 2500)
  }
})

async function flush(): Promise<void> {
  clearTimeout(saveTimer)
  savestateEl.title = ''
  if (!provider.hasFile()) return
  if (saving || renaming) {
    savePending = true
    return
  }
  if (!dirty || conflict) return
  const p = provider
  const text = view.state.doc.toString()
  saving = true
  savestateEl.textContent = 'saving…'
  try {
    inflightSave = p.save(text)
    await inflightSave
    failures = 0
    // The file may have been switched, or more typing may have arrived, while
    // the save was in flight — only then is the state NOT clean.
    if (p === provider && view.state.doc.toString() === text) {
      setDirty(false)
      const key = p.fileKey()
      if (key) clearDraft(key)
      const t = new Date()
      savestateEl.textContent = `saved ${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`
    } else if (p === provider) {
      savestateEl.textContent = 'unsaved'
      saveTimer = window.setTimeout(() => void flush(), 2500)
    }
  } catch (err) {
    if (p === provider) onSaveError(err)
    console.error(err)
  } finally {
    saving = false
    if (savePending) {
      savePending = false
      void flush()
    }
  }
}

function onSaveError(err: unknown): void {
  const key = provider.fileKey()
  if (key) saveDraft(key, view.state.doc.toString())
  if (err instanceof ConflictError) {
    setConflict(true)
    if (!document.hidden) showConflict()
    return
  }
  if (err instanceof RefusedError) {
    savestateEl.textContent = `not saved — ${err.message.match(/HTTP \d+/)?.[0] ?? 'refused'}`
    savestateEl.title = `${err.message}. What you’ve written is kept on this device.`
    return
  }
  const wait = RETRY_MS[Math.min(failures, RETRY_MS.length - 1)]
  failures++
  savestateEl.textContent = 'not saved — retrying'
  clearTimeout(saveTimer)
  saveTimer = window.setTimeout(() => void flush(), wait)
}

window.addEventListener('online', () => void flush())

// ---------- when the file changed elsewhere ----------

function setConflict(value: boolean): void {
  conflict = value
  savestateEl.classList.toggle('conflict', value)
  savestateEl.onclick = value ? showConflict : null
  if (value) savestateEl.textContent = 'changed elsewhere…'
}

function showConflict(): void {
  const p = provider
  const act = (run: () => Promise<void>) => async () => {
    closeOverlay?.()
    try {
      await inflightSave.catch(() => {})
      if (p === provider) await run()
    } catch (err) {
      alert(err instanceof Error ? err.message : String(err))
    }
  }
  const openTheirs = async () => {
    const key = p.fileKey()
    const file = await p.reload()
    // Only now that the other version is here is it safe to let go of this one.
    if (key) clearDraft(key)
    adoptFile(file)
  }
  showOverlay(el('div', {}, [
    el('h2', {}, [
      el('span', {}, ['Changed elsewhere']),
      el('span', { className: 'panel-path' }, [filenameEl.textContent ?? ''])
    ]),
    el('p', { className: 'overlay-note' }, [
      'This file was changed somewhere else after you opened it here. Nothing has been ' +
      'overwritten. Which version do you want?'
    ]),
    el('div', { className: 'panel-buttons stacked' }, [
      el('button', {
        textContent: 'Keep both: save mine as a copy',
        onclick: act(async () => {
          const name = await p.saveCopy(view.state.doc.toString())
          if (!name) return
          await openTheirs()
          savestateEl.textContent = `yours is in ${name}`
        })
      }),
      el('button', { textContent: 'Use the other version, drop mine', onclick: act(openTheirs) }),
      el('button', {
        textContent: 'Use mine, overwrite the other',
        onclick: act(async () => {
          const text = view.state.doc.toString()
          await p.save(text, true)
          setConflict(false)
          // Typing may have gone on while it was saving.
          setDirty(view.state.doc.toString() !== text)
          const key = p.fileKey()
          if (key && !dirty) clearDraft(key)
          savestateEl.textContent = dirty ? 'unsaved' : 'saved yours'
          void flush()
        })
      }),
      el('button', { textContent: 'Decide later', onclick: () => closeOverlay?.() })
    ])
  ]))
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'hidden') {
    // Back again: a save that failed in the background gets another go.
    if (!conflict) void flush()
    return
  }
  // Last reliable moment before the OS may kill the page (common for
  // backgrounded mobile PWAs): write the draft synchronously — the 500ms
  // debounce may not have fired — then start the real save.
  if (dirty && provider.hasFile()) {
    const key = provider.fileKey()
    if (key) saveDraft(key, view.state.doc.toString())
  }
  void flush()
})
window.addEventListener('blur', () => void flush())

// ---------- open / new ----------

function adoptFile(file: OpenedFile): void {
  setConflict(false)
  failures = 0
  let text = file.text
  const draft = loadDraft(file.key)
  let recovered = false
  if (draft && draft.text !== file.text) {
    // Deliberately not gated on timestamps: draft.ts is this device's clock,
    // file.lastModified may be the server's — they aren't comparable. The
    // text difference is the real signal; the first line lets the user judge.
    const firstLine = (draft.text.split('\n').find(l => l.trim()) ?? '(empty)').slice(0, 80)
    recovered = confirm(
      `An unsaved local draft of ${file.name} (from ${new Date(draft.ts).toLocaleString()}) differs from the file. It starts:\n\n` +
      `“${firstLine}”\n\n` +
      `Recover the draft? (Cancel keeps the file's version and discards the draft.)`
    )
    if (recovered) text = draft.text
    else clearDraft(file.key)
  }
  setDoc(view, text)
  // Fresh state, so the history is empty again.
  syncUndo()
  wordcountEl.textContent = `${countWords(text)} words`
  filenameEl.textContent = file.name
  filenameEl.classList.remove('linkish')
  filenameEl.classList.add('renamable')
  filenameEl.title = 'Rename (F2)'
  filenameEl.onclick = () => void renameFile()
  document.title = file.name
  setDirty(recovered)
  savestateEl.textContent = recovered ? 'recovered draft — unsaved' : file.notice ?? ''
  if (recovered) saveTimer = window.setTimeout(() => void flush(), 2500)
  view.focus()
}

async function openFile(): Promise<void> {
  // Text typed before any file exists is persisted nowhere — don't wipe it silently.
  if (!provider.hasFile() && view.state.doc.length > 0 &&
      !confirm('Discard the unsaved text in the editor?')) return
  await flush()
  // Fresh provider so storage-mode changes apply; only adopted on success,
  // so a cancelled picker leaves the current file still saveable.
  const candidate = makeProvider()
  try {
    const file = await candidate.open()
    if (file) {
      // The editor is focused and editable between picker steps — save any
      // typing that happened mid-flow to the still-open old file first.
      if (dirty && provider.hasFile()) await flush()
      adoptFile(file)
      provider = candidate
    }
  } catch (err) {
    alert(err instanceof Error ? err.message : String(err))
  }
}

async function newFile(): Promise<void> {
  await flush()
  // Text typed before any file exists becomes the new file's content
  // instead of being blanked.
  const carried = !provider.hasFile() && view.state.doc.length > 0
    ? view.state.doc.toString()
    : null
  const candidate = makeProvider()
  try {
    const file = await candidate.create()
    if (!file) return
    if (carried) file.text = carried
    adoptFile(file)
    provider = candidate
    if (carried) {
      setDirty(true)
      // The carried text exists only in memory until the save lands, and the
      // file on disk/server is currently empty — net it immediately.
      saveDraft(file.key, carried)
      savestateEl.textContent = 'unsaved'
      saveTimer = window.setTimeout(() => void flush(), 1000)
    }
  } catch (err) {
    alert(err instanceof Error ? err.message : String(err))
  }
}

// Renaming has to happen here rather than in Nextcloud or Explorer: the editor
// keeps saving to the path it opened, so a rename behind its back just gets
// the old name recreated by the next autosave.
async function renameFile(): Promise<void> {
  const p = provider
  if (!p.hasFile() || !p.rename || renaming) return
  renaming = true
  const oldKey = p.fileKey()
  try {
    // A save already in flight still targets the old path; let it land first.
    await inflightSave.catch(() => {})
    const name = await p.rename()
    if (name && p === provider) {
      filenameEl.textContent = name
      document.title = name
      const newKey = p.fileKey()
      if (oldKey && newKey && newKey !== oldKey) moveDraft(oldKey, newKey)
    }
  } catch (err) {
    alert(err instanceof Error ? err.message : String(err))
  } finally {
    renaming = false
    // Anything typed or held meanwhile now goes to the new name.
    savePending = false
    void flush()
  }
}

document.getElementById('btn-open')!.addEventListener('click', () => void openFile())
document.getElementById('btn-new')!.addEventListener('click', () => void newFile())

// pointerdown default = blur the editor, which on Android also drops the
// keyboard and the cursor position; suppress it so undo is a pure edit.
undoBtn.addEventListener('pointerdown', e => e.preventDefault())
undoBtn.addEventListener('click', () => {
  undoEdit(view)
  // undoEdit's document change re-runs this via onChange, but not when there
  // was nothing left to undo.
  syncUndo()
})

window.addEventListener('keydown', e => {
  if (e.defaultPrevented) return // already handled (e.g. CodeMirror's own Ctrl+F)
  if (e.key === 'F2') { e.preventDefault(); void renameFile(); return }
  const mod = e.ctrlKey || e.metaKey
  if (!mod) return
  const key = e.key.toLowerCase() // Caps Lock reports 'O', not 'o'
  if (key === 'o') { e.preventDefault(); void openFile() }
  else if (key === 's') { e.preventDefault(); void flush() }
  else if (key === ',') { e.preventDefault(); openSettings() }
  else if (key === 'f') { e.preventDefault(); openSearchPanel(view) }
})

// ---------- settings panel ----------

function numField(label: string, value: number, step: number): [HTMLDivElement, HTMLInputElement] {
  const input = el('input', { type: 'number', step: String(step), value: String(value) })
  return [el('div', { className: 'field' }, [el('label', {}, [label]), input]), input]
}

function textField(label: string, value: string, placeholder = '', type = 'text'): [HTMLDivElement, HTMLInputElement] {
  const input = el('input', { className: 'wide', type, value, placeholder })
  return [el('div', { className: 'field' }, [el('label', {}, [label]), input]), input]
}

function openSettings(): void {
  const [fsRow, fsIn] = numField('Font size (pt)', settings.fontSizePt, 0.5)
  const [lhRow, lhIn] = numField('Line height', settings.lineHeight, 0.05)
  const [inRow, inIn] = numField('First-line indent (cm)', settings.indentCm, 0.01)
  const [mwRow, mwIn] = numField('Column width (cm)', settings.measureCm, 0.5)
  const [pgRow, pgIn] = numField('Paragraph spacing (em)', settings.paraGapEm, 0.05)

  const rows: HTMLElement[] = [el('h2', {}, [el('span', {}, ['Settings'])]), fsRow, lhRow, inRow, mwRow, pgRow]

  const modeSel = el('select', {}, (
    [['auto', 'Automatic'], ['local', 'Local files'], ['nextcloud', 'Nextcloud']] as const
  ).map(([value, label]) => el('option', { value, textContent: label, selected: settings.storageMode === value })))
  rows.push(
    el('h3', {}, ['Storage (this device)']),
    el('div', { className: 'field' }, [el('label', {}, ['Files come from']), modeSel])
  )

  const [srvRow, srvIn] = textField('Server URL', settings.davServer, 'blank = this site')
  const [usrRow, usrIn] = textField('Username', settings.davUser)
  const [pwRow, pwIn] = textField('App password', settings.davPassword, '', 'password')
  const [fldRow, fldIn] = textField('Folder', settings.davFolder)
  const davIns = [srvIn, usrIn, pwIn, fldIn]
  rows.push(el('h3', {}, ['Nextcloud']), srvRow, usrRow, pwRow, fldRow)

  rows.push(
    el('div', { className: 'panel-buttons' }, [
      el('button', {
        textContent: 'Reset typography',
        onclick: () => {
          const d = defaultSettings()
          fsIn.value = String(d.fontSizePt); lhIn.value = String(d.lineHeight)
          inIn.value = String(d.indentCm); mwIn.value = String(d.measureCm)
          pgIn.value = String(d.paraGapEm)
        }
      }),
      el('button', {
        textContent: 'Save',
        onclick: () => {
          const indentVal = Number(inIn.value)
          const gapVal = Number(pgIn.value)
          settings = {
            ...settings,
            fontSizePt: Number(fsIn.value) || settings.fontSizePt,
            lineHeight: Number(lhIn.value) || settings.lineHeight,
            // 0 is a legitimate indent (and gap), NaN is not — don't persist junk.
            indentCm: Number.isFinite(indentVal) ? indentVal : settings.indentCm,
            paraGapEm: Number.isFinite(gapVal) ? Math.max(0, gapVal) : settings.paraGapEm,
            measureCm: Number(mwIn.value) || settings.measureCm,
            storageMode: modeSel.value as StorageMode,
            davServer: davIns[0].value.trim(),
            davUser: davIns[1].value.trim(),
            davPassword: davIns[2].value,
            // Blank falls back to the default rather than a second literal —
            // the two drifting apart is how a folder nobody has gets saved.
            davFolder: davIns[3].value.trim() || defaultSettings().davFolder
          }
          saveSettings(settings)
          applySettings(settings)
          closeOverlay?.()
        }
      })
    ])
  )
  showOverlay(el('div', {}, rows))
}

document.getElementById('btn-settings')!.addEventListener('click', openSettings)

view.focus()

sweepDrafts(30)

// A reload drops the open file; offer to restore the last one. On the
// desktop path the browser may re-prompt for permission — that's why this
// is a click, not automatic.
void (async () => {
  if (provider.hasFile() || !provider.lastFileLabel || !provider.reopenLast) return
  const label = await provider.lastFileLabel()
  if (!label || provider.hasFile()) return
  filenameEl.textContent = `reopen ${label}`
  filenameEl.classList.add('linkish')
  let reopening = false
  filenameEl.onclick = async () => {
    if (reopening) return
    // Same guard as openFile: scratch typing is persisted nowhere.
    if (view.state.doc.length > 0 &&
        !confirm('Discard the unsaved text in the editor?')) return
    reopening = true
    const before = view.state.doc
    try {
      const file = await provider.reopenLast!()
      // Something may have been typed while it was loading.
      if (file && view.state.doc !== before && view.state.doc.length > 0 &&
          !confirm('Discard the unsaved text in the editor?')) {
        provider = makeProvider() // or that text would be saved into the file
        return
      }
      if (file) {
        adoptFile(file)
      } else {
        // Last file is gone (moved/deleted) or permission was declined —
        // stop offering it.
        filenameEl.textContent = 'no file'
        filenameEl.classList.remove('linkish')
        filenameEl.onclick = null
      }
    } catch (err) {
      alert(err instanceof Error ? err.message : String(err))
    } finally {
      reopening = false
    }
  }
})()

if (import.meta.env.DEV) {
  ;(window as unknown as Record<string, unknown>).__view = view
  ;(window as unknown as Record<string, unknown>).__debug = () =>
    ({ dirty, saving, savePending, hasFile: provider.hasFile() })
}
