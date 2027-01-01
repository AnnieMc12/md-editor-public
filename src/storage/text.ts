// Turning a file's bytes into text and back without changing what the writer
// didn't touch.

export interface TextFormat {
  crlf: boolean // Windows line endings
  bom: boolean  // starts with a byte-order mark
}

export interface DecodedText {
  text: string // always \n line endings, which is what the editor works in
  format: TextFormat
  // Set when the file wasn't UTF-8. Saving converts it, which is worth saying.
  convertedFrom: string | null
}

export const PLAIN: TextFormat = { crlf: false, bom: false }

export function decodeText(buffer: ArrayBuffer): DecodedText {
  const bytes = new Uint8Array(buffer)
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
  let raw: string
  let convertedFrom: string | null = null
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    raw = new TextDecoder('utf-16le').decode(buffer)
    convertedFrom = 'UTF-16'
  } else if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    raw = new TextDecoder('utf-16be').decode(buffer)
    convertedFrom = 'UTF-16'
  } else {
    try {
      raw = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
    } catch {
      // Old Windows files. Read as UTF-8 regardless, every curly quote would
      // become a replacement character and the next save would make it stick.
      raw = new TextDecoder('windows-1252').decode(buffer)
      convertedFrom = 'Windows-1252'
    }
  }
  const crlfs = raw.split('\r\n').length - 1
  const lfs = raw.split('\n').length - 1 - crlfs
  return {
    text: raw.replace(/\r\n?/g, '\n'),
    format: { crlf: crlfs > lfs, bom },
    convertedFrom
  }
}

export function encodeText(text: string, format: TextFormat): string {
  return (format.bom ? '\ufeff' : '') + (format.crlf ? text.replace(/\n/g, '\r\n') : text)
}

// "ch1.md" → "ch1 (my copy).md", then "ch1 (my copy 2).md"
export function copyName(name: string, n: number): string {
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  return `${stem} (my copy${n > 1 ? ` ${n}` : ''})${ext}`
}
