import { ConflictError, conversionNotice, type OpenedFile, type StorageProvider } from './provider'
import { copyName, decodeText, encodeText, PLAIN, type TextFormat } from './text'
import { rememberHandle, latestHandle, removeHandle } from './handle-store'

const MD_TYPES: FilePickerAcceptType[] = [
  { description: 'Markdown', accept: { 'text/markdown': ['.md', '.markdown', '.txt'] } }
]

export function fsSupported(): boolean {
  return 'showOpenFilePicker' in window
}

function sameBytes(a: ArrayBuffer, b: ArrayBuffer): boolean {
  const x = new Uint8Array(a), y = new Uint8Array(b)
  return x.length === y.length && x.every((byte, i) => byte === y[i])
}

export class FsProvider implements StorageProvider {
  private handle: FileSystemFileHandle | null = null
  private id: string | null = null
  // What the file was when last read or written here, to notice when
  // something else (a sync client, another program) changes it.
  private lastModified = 0
  private lastText = ''
  private format: TextFormat = PLAIN

  // Nothing is adopted until the text is in hand: a file that is "open" while
  // the editor is still empty would have the emptiness autosaved over it.
  private async adopt(handle: FileSystemFileHandle): Promise<OpenedFile> {
    const file = await handle.getFile()
    const { text, format, convertedFrom } = decodeText(await file.arrayBuffer())
    const id = await rememberHandle(handle)
    this.handle = handle
    this.id = id
    this.lastModified = file.lastModified
    this.lastText = text
    this.format = format
    return {
      name: handle.name,
      text,
      lastModified: file.lastModified,
      key: `fs:${id}`,
      notice: conversionNotice(convertedFrom)
    }
  }

  private async changedElsewhere(handle: FileSystemFileHandle): Promise<boolean> {
    const file = await handle.getFile()
    if (file.lastModified === this.lastModified) return false
    // Sync clients and backups touch dates without touching the text.
    return decodeText(await file.arrayBuffer()).text !== this.lastText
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
    this.format = PLAIN
    await this.save('', true)
    return { name: handle.name, text: '', lastModified: Date.now(), key: `fs:${this.id}` }
  }

  async save(text: string, overwrite = false): Promise<void> {
    const handle = this.handle
    if (!handle) throw new Error('no file open')
    if ((await handle.queryPermission({ mode: 'readwrite' })) !== 'granted') {
      if ((await handle.requestPermission({ mode: 'readwrite' })) !== 'granted') {
        throw new Error('write permission denied')
      }
    }
    if (!overwrite && await this.changedElsewhere(handle)) {
      throw new ConflictError(`${handle.name} was changed by something else since it was opened here.`)
    }
    const writable = await handle.createWritable()
    await writable.write(encodeText(text, this.format))
    await writable.close()
    this.lastModified = (await handle.getFile()).lastModified
    this.lastText = text
  }

  async reload(): Promise<OpenedFile> {
    if (!this.handle) throw new Error('no file open')
    return this.adopt(this.handle)
  }

  async saveCopy(text: string): Promise<string | null> {
    if (!this.handle) throw new Error('no file open')
    let dest: FileSystemFileHandle
    try {
      dest = await window.showSaveFilePicker({
        types: MD_TYPES, suggestedName: copyName(this.handle.name, 1), startIn: this.handle
      })
    } catch {
      return null // dialog dismissed
    }
    if (await dest.isSameEntry(this.handle)) {
      throw new Error('That’s the file that changed. Pick another name for your copy.')
    }
    const writable = await dest.createWritable()
    await writable.write(encodeText(text, this.format))
    await writable.close()
    return dest.name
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
    // Bytes, not text, so a file in an old encoding comes through untouched.
    const original = await (await old.getFile()).arrayBuffer()
    let dest: FileSystemFileHandle
    try {
      dest = await window.showSaveFilePicker({ types: MD_TYPES, suggestedName: old.name, startIn: old })
    } catch {
      return null // dialog dismissed
    }
    const writable = await dest.createWritable()
    await writable.write(original)
    await writable.close()
    if (await dest.isSameEntry(old)) {
      this.lastModified = (await dest.getFile()).lastModified
      return null
    }
    // remove() is permanent (no Recycle Bin), so check the copy first.
    const copy = await dest.getFile()
    if (!sameBytes(await copy.arrayBuffer(), original)) {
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
    // lastText stays as it was: if the old file had been changed elsewhere,
    // so has the new one, and the next save should still notice.
    this.lastModified = decodeText(original).text === this.lastText ? copy.lastModified : 0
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
