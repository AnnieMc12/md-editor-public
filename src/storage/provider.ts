export interface OpenedFile {
  name: string
  text: string
  lastModified: number | null
  key: string
}

export interface StorageProvider {
  open(): Promise<OpenedFile | null>
  create(): Promise<OpenedFile | null>
  save(text: string): Promise<void>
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
