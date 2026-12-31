import type { OpenedFile, StorageProvider } from './provider'
import { rememberHandle, latestHandle, removeHandle } from './handle-store'

const MD_TYPES: FilePickerAcceptType[] = [
  { description: 'Markdown', accept: { 'text/markdown': ['.md', '.markdown', '.txt'] } }
]

export function fsSupported(): boolean {
  return 'showOpenFilePicker' in window
}

export class FsProvider implements StorageProvider {
  private handle: FileSystemFileHandle | null = null
  private id: string | null = null

  private async adopt(handle: FileSystemFileHandle): Promise<OpenedFile> {
    const file = await handle.getFile()
    const id = await rememberHandle(handle)
    this.handle = handle
    this.id = id
    return {
      name: handle.name,
      text: await file.text(),
      lastModified: file.lastModified,
      key: `fs:${id}`
    }
  }

  async open(): Promise<OpenedFile | null> {
    let handle: FileSystemFileHandle
    try {
      ;[handle] = await window.showOpenFilePicker({ types: MD_TYPES })
    } catch {
      return null // picker dismissed
    }
    return this.adopt(handle)
  }

  async create(): Promise<OpenedFile | null> {
    let handle: FileSystemFileHandle
    try {
      handle = await window.showSaveFilePicker({ types: MD_TYPES, suggestedName: 'untitled.md' })
    } catch {
      return null
    }
    this.handle = handle
    this.id = await rememberHandle(handle)
    await this.save('')
    return { name: handle.name, text: '', lastModified: Date.now(), key: `fs:${this.id}` }
  }

  async save(text: string): Promise<void> {
    if (!this.handle) throw new Error('no file open')
    if ((await this.handle.queryPermission({ mode: 'readwrite' })) !== 'granted') {
      if ((await this.handle.requestPermission({ mode: 'readwrite' })) !== 'granted') {
        throw new Error('write permission denied')
      }
    }
    const writable = await this.handle.createWritable()
    await writable.write(text)
    await writable.close()
  }

  // Not handle.move(): Chromium's move() silently replaces an existing file of
  // the new name, and there is no checking first — a file picked from the open
  // dialog comes with no handle on its folder. The save dialog asks before
  // replacing, so rename is "save as" followed by deleting the old file.
  async rename(): Promise<string | null> {
    if (!this.handle || !this.id) throw new Error('no file open')
    const old = this.handle
    if (!('remove' in old)) throw new Error('This browser can’t delete files, so it can’t rename them either.')
    // Read before the dialog: Chromium creates or empties the chosen file as
    // soon as it closes, and the choice may be this very file.
    const text = await (await old.getFile()).text()
    let dest: FileSystemFileHandle
    try {
      dest = await window.showSaveFilePicker({ types: MD_TYPES, suggestedName: old.name, startIn: old })
    } catch {
      return null // dialog dismissed
    }
    const writable = await dest.createWritable()
    await writable.write(text)
    await writable.close()
    if (await dest.isSameEntry(old)) return null
    // remove() is permanent (no Recycle Bin), so check the copy first.
    if ((await (await dest.getFile()).text()) !== text) {
      throw new Error(`The copy at ${dest.name} doesn’t match — ${old.name} was left alone.`)
    }
    try {
      await old.remove()
    } catch {
      throw new Error(
        `${dest.name} was created, but ${old.name} couldn’t be deleted, so the editor stays on ` +
        `${old.name}. Delete whichever copy you don’t want.`
      )
    }
    const oldId = this.id
    this.handle = dest
    this.id = await rememberHandle(dest)
    // Otherwise "reopen" would keep offering the deleted file.
    void removeHandle(oldId)
    return dest.name
  }

  hasFile(): boolean { return this.handle !== null }
  fileKey(): string | null { return this.id ? `fs:${this.id}` : null }

  async lastFileLabel(): Promise<string | null> {
    return (await latestHandle())?.name ?? null
  }

  // Must be called from a user gesture: the browser may need to re-prompt
  // for permission on the stored handle.
  async reopenLast(): Promise<OpenedFile | null> {
    const rec = await latestHandle()
    if (!rec) return null
    let perm = await rec.handle.queryPermission({ mode: 'readwrite' })
    if (perm !== 'granted') perm = await rec.handle.requestPermission({ mode: 'readwrite' })
    if (perm !== 'granted') return null
    try {
      return await this.adopt(rec.handle)
    } catch (err) {
      // File moved or deleted since: evict the dead record so the app stops
      // offering it on every launch. (WebDAV twin does the same on 404.)
      if (err instanceof DOMException && err.name === 'NotFoundError') {
        await removeHandle(rec.id)
        return null
      }
      throw err
    }
  }
}
