// Local safety-net copy of the open document, in case of crash or lost
// connection. One draft per file key.

interface Draft {
  text: string
  ts: number
}

const prefix = 'md-editor-draft:'

export function saveDraft(key: string, text: string): void {
  try {
    localStorage.setItem(prefix + key, JSON.stringify({ text, ts: Date.now() }))
  } catch {
    // Quota exceeded — the autosave path is still the real save; ignore.
  }
}

export function loadDraft(key: string): Draft | null {
  const raw = localStorage.getItem(prefix + key)
  if (!raw) return null
  try {
    const draft = JSON.parse(raw)
    // A malformed record must not throw later inside adoptFile.
    if (typeof draft?.text !== 'string' || typeof draft?.ts !== 'number') return null
    return draft
  } catch {
    return null
  }
}

export function clearDraft(key: string): void {
  localStorage.removeItem(prefix + key)
}

// A renamed file keeps its draft. Anything already under the new key belonged
// to an earlier file of that name, which the rename has replaced or which was
// already gone — left there, it would raise a bogus recovery prompt.
export function moveDraft(from: string, to: string): void {
  const raw = localStorage.getItem(prefix + from)
  if (raw === null) {
    localStorage.removeItem(prefix + to)
    return
  }
  try {
    localStorage.setItem(prefix + to, raw)
    localStorage.removeItem(prefix + from)
  } catch {
    // Quota exceeded — the draft stays under the old key; the save path is
    // the real copy anyway.
  }
}

// Drafts are normally cleared on successful save; abandoned ones would sit in
// localStorage (capped ~5MB) forever. Called once at startup.
export function sweepDrafts(maxAgeDays: number): void {
  const cutoff = Date.now() - maxAgeDays * 86_400_000
  for (const k of Object.keys(localStorage)) {
    if (!k.startsWith(prefix)) continue
    try {
      const draft = JSON.parse(localStorage.getItem(k)!)
      if (typeof draft?.ts !== 'number' || draft.ts < cutoff) localStorage.removeItem(k)
    } catch {
      localStorage.removeItem(k)
    }
  }
}
