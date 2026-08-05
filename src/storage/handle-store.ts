// Persists FileSystemFileHandles in IndexedDB (they are structured-cloneable).
// Each handle gets a stable generated id, used to key localStorage drafts —
// bare filenames collide across folders (every ch1.md would share one draft).

export interface HandleRecord {
  id: string
  handle: FileSystemFileHandle
  name: string
  lastOpened: number
}

const DB = 'md-editor'
const STORE = 'handles'

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1)
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' })
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

async function allRecords(): Promise<HandleRecord[]> {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE).objectStore(STORE).getAll()
    req.onsuccess = () => resolve(req.result as HandleRecord[])
    req.onerror = () => reject(req.error)
  })
}

async function put(rec: HandleRecord): Promise<void> {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE, 'readwrite').objectStore(STORE).put(rec)
    req.onsuccess = () => resolve()
    req.onerror = () => reject(req.error)
  })
}

export async function removeHandle(id: string): Promise<void> {
  try {
    const db = await openDb()
    await new Promise<void>((resolve, reject) => {
      const req = db.transaction(STORE, 'readwrite').objectStore(STORE).delete(id)
      req.onsuccess = () => resolve()
      req.onerror = () => reject(req.error)
    })
  } catch {
    // best-effort cleanup
  }
}

// Returns the stable id for this handle, creating a record if it's new.
export async function rememberHandle(handle: FileSystemFileHandle): Promise<string> {
  try {
    for (const rec of await allRecords()) {
      // Handles for files untouched in half a year just slow this loop down.
      if (Date.now() - rec.lastOpened > 180 * 86_400_000) {
        void removeHandle(rec.id)
        continue
      }
      if (await handle.isSameEntry(rec.handle)) {
        await put({ ...rec, name: handle.name, lastOpened: Date.now() })
        return rec.id
      }
    }
    const id = crypto.randomUUID()
    await put({ id, handle, name: handle.name, lastOpened: Date.now() })
    return id
  } catch {
    // IndexedDB unavailable — degrade to the old filename key.
    return `name:${handle.name}`
  }
}

export async function latestHandle(): Promise<HandleRecord | null> {
  try {
    const recs = await allRecords()
    recs.sort((a, b) => b.lastOpened - a.lastOpened)
    return recs[0] ?? null
  } catch {
    return null
  }
}
