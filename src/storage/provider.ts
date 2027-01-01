export interface OpenedFile {
  name: string
  text: string
  lastModified: number | null
  key: string
  // Something the writer should know about this file, if anything.
  notice?: string
}

// The file was changed by something else since it was read here. Saving would
// throw that away, so somebody has to choose.
export class ConflictError extends Error {
  override name = 'ConflictError'
}

// The save was turned down for a reason that trying again won't fix.
export class RefusedError extends Error {
  override name = 'RefusedError'
}

export interface StorageProvider {
  open(): Promise<OpenedFile | null>
  create(): Promise<OpenedFile | null>
  // Throws ConflictError, having written nothing, if the file changed
  // elsewhere — unless told to overwrite it anyway.
  save(text: string, overwrite?: boolean): Promise<void>
  // Reads the open file again, as it is now.
  reload(): Promise<OpenedFile>
  // Writes the text to a new file beside the open one, which stays open.
  // Resolves to the new file's name, or null if the user backed out.
  saveCopy(text: string): Promise<string | null>
  hasFile(): boolean
  fileKey(): string | null
  // Restoring the previously opened file after a reload. lastFileLabel is a
  // cheap peek for UI; reopenLast may prompt for permission (user gesture).
  lastFileLabel?(): Promise<string | null>
  reopenLast?(): Promise<OpenedFile | null>
  // Renames the open file and keeps it open under the new name. Resolves to
  // that name, or null if the user backed out (or kept the old name).
  rename?(): Promise<string | null>
}

export function conversionNotice(from: string | null): string | undefined {
  return from ? `opened as ${from} — saves as UTF-8` : undefined
}
