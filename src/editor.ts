import { EditorView, ViewPlugin, ViewUpdate, Decoration, DecorationSet, keymap, drawSelection, placeholder } from '@codemirror/view'
import { EditorState, Range, type Extension } from '@codemirror/state'
import { history, historyKeymap, defaultKeymap, undo, undoDepth } from '@codemirror/commands'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { syntaxTree } from '@codemirror/language'
import { search, searchKeymap } from '@codemirror/search'

// Decoration classes for markdown constructs. The document text is untouched:
// syntax markers remain real, editable characters; these only style them.

const markDeco = Decoration.mark({ class: 'cm-md-mark' })
const strongDeco = Decoration.mark({ class: 'cm-md-strong' })
const emDeco = Decoration.mark({ class: 'cm-md-em' })
const codeDeco = Decoration.mark({ class: 'cm-md-code' })
const bqLineDeco = Decoration.line({ class: 'cm-md-bq' })
const blankLineDeco = Decoration.line({ class: 'cm-md-blank' })
const headingLineDecos = new Map(
  [1, 2, 3, 4, 5, 6].map(n => [n, Decoration.line({ class: `cm-md-h${n}` })])
)

function buildDecorations(view: EditorView): DecorationSet {
  const ranges: Range<Decoration>[] = []
  const decoratedLines = new Set<string>()

  const lineDeco = (from: number, to: number, deco: Decoration) => {
    const doc = view.state.doc
    let line = doc.lineAt(from)
    for (;;) {
      const dedupeKey = `${line.from}:${deco.spec.class}`
      if (!decoratedLines.has(dedupeKey)) {
        decoratedLines.add(dedupeKey)
        ranges.push(deco.range(line.from))
      }
      if (line.to >= to) break
      line = doc.lineAt(line.to + 1)
    }
  }

  // Markdown needs blank lines between paragraphs. Render them shorter than
  // a text line (height set by the paragraph-spacing setting) — full-height
  // gaps read as double-spacing, invisible ones made it impossible to tell
  // whether a paragraph was actually broken. The line the cursor is on is
  // exempt and stays full height so the caret is visible.
  const cursor = view.state.selection.main.head
  for (const { from, to } of view.visibleRanges) {
    let pos = from
    while (pos <= to) {
      const line = view.state.doc.lineAt(pos)
      if (line.length === 0 && cursor !== line.from) {
        ranges.push(blankLineDeco.range(line.from))
      }
      pos = line.to + 1
    }
  }

  for (const { from, to } of view.visibleRanges) {
    syntaxTree(view.state).iterate({
      from, to,
      enter(node) {
        const name = node.name
        if (name === 'StrongEmphasis') {
          ranges.push(strongDeco.range(node.from, node.to))
        } else if (name === 'Emphasis') {
          ranges.push(emDeco.range(node.from, node.to))
        } else if (name === 'InlineCode') {
          ranges.push(codeDeco.range(node.from, node.to))
        } else if (name === 'EmphasisMark' || name === 'HeaderMark' || name === 'QuoteMark' || name === 'CodeMark') {
          ranges.push(markDeco.range(node.from, node.to))
        } else if (/^ATXHeading(\d)$/.test(name)) {
          // Setext headings (text with ---/=== underneath) are deliberately
          // NOT styled: typing a lone "-" under a paragraph would make the
          // whole paragraph flash into a heading mid-keystroke.
          const level = Number(name.slice(-1))
          lineDeco(node.from, node.to, headingLineDecos.get(level)!)
        } else if (name === 'Blockquote') {
          lineDeco(node.from, node.to, bqLineDeco)
        }
      }
    })
  }
  return Decoration.set(ranges, true)
}

const markdownStyling = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet
    constructor(view: EditorView) {
      this.decorations = buildDecorations(view)
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged || update.selectionSet ||
          syntaxTree(update.startState) !== syntaxTree(update.state)) {
        this.decorations = buildDecorations(update.view)
      }
    }
  },
  { decorations: v => v.decorations }
)

// Typography must go through EditorView.theme so it outranks CodeMirror's
// injected base theme (which sets a monospace font and 1.4 line-height).
const typography = EditorView.theme({
  '.cm-scroller': {
    fontFamily: '"Times New Roman", "Liberation Serif", "Tinos", serif',
    fontSize: 'var(--font-size)',
    lineHeight: 'var(--line-height)'
  },
  // The column layout must live here too: the base theme sets margin AND
  // padding on .cm-content through a two-class selector, so the same rules
  // in style.css silently lose — the ribbon sat hard left on wide screens
  // and the 40vh bottom headroom never applied.
  '.cm-content': {
    maxWidth: 'var(--measure)',
    margin: '0 auto',
    padding: '2.5rem 1rem 40vh 1rem'
  },
  '.cm-line': {
    padding: '0'
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeft: '1.5px solid var(--accent)'
  },
  // Same trap as .cm-content: the base theme paints .cm-panels light grey
  // (#f5f5f5) at a specificity plain style.css rules can't beat — the find
  // bar chrome has to be themed from here.
  '.cm-panels': {
    background: '#121211',
    color: 'var(--fg)'
  },
  '.cm-panels.cm-panels-top': {
    borderBottom: '1px solid #2e2e2b'
  },
  '.cm-selectionBackground': {
    background: '#3a4150'
  },
  '&.cm-focused .cm-selectionBackground': {
    background: '#3a4150'
  }
})

function baseExtensions(onChange: (view: EditorView) => void): Extension[] {
  return [
    history(),
    drawSelection(),
    EditorView.lineWrapping,
    // CodeMirror sets spellcheck="false" on its contenteditable by default;
    // this is prose, so hand spelling/autocorrect back to the browser.
    EditorView.contentAttributes.of({ spellcheck: 'true', autocorrect: 'on', autocapitalize: 'sentences' }),
    typography,
    markdown({ base: markdownLanguage }),
    markdownStyling,
    search({ top: true }),
    placeholder('Open a file (Ctrl+O) or create one to begin.'),
    keymap.of([...searchKeymap, ...historyKeymap, ...defaultKeymap]),
    EditorView.updateListener.of(update => {
      if (update.docChanged) onChange(update.view)
    })
  ]
}

const viewExtensions = new WeakMap<EditorView, Extension[]>()

export function createEditor(parent: HTMLElement, onChange: (view: EditorView) => void): EditorView {
  const extensions = baseExtensions(onChange)
  const view = new EditorView({
    parent,
    state: EditorState.create({ doc: '', extensions })
  })
  viewExtensions.set(view, extensions)
  return view
}

// Replaces the document with a FRESH state: new undo history, scroll position
// and selection, so undo can never cross a file boundary (which previously
// could resurrect file A's text inside file B and autosave it there).
export function setDoc(view: EditorView, text: string): void {
  view.setState(EditorState.create({ doc: text, extensions: viewExtensions.get(view)! }))
}

// Undo, driven by the status-bar button: the phone has no Ctrl+Z, and with
// autosave an accidental deletion reaches the file within seconds. Refocuses
// so the tap doesn't cost the cursor. History is per-file (see setDoc), so
// this can never pull text across a file boundary.
export function undoEdit(view: EditorView): boolean {
  const undone = undo(view)
  view.focus()
  return undone
}

export function undoAvailable(view: EditorView): boolean {
  return undoDepth(view.state) > 0
}

export function countWords(text: string): number {
  const words = text.match(/[\p{L}\p{N}]+(?:['’\-_][\p{L}\p{N}]+)*/gu)
  return words ? words.length : 0
}
