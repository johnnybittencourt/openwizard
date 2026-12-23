// Monaco as the file viewer and editor. Loaded only through import('./monaco.js') so it stays in its own chunk.
import * as monaco from 'monaco-editor/esm/vs/editor/editor.api'
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker'
import 'monaco-editor/esm/vs/basic-languages/typescript/typescript.contribution'
import 'monaco-editor/esm/vs/basic-languages/javascript/javascript.contribution'
import 'monaco-editor/esm/vs/basic-languages/css/css.contribution'
import 'monaco-editor/esm/vs/basic-languages/scss/scss.contribution'
import 'monaco-editor/esm/vs/basic-languages/html/html.contribution'
import 'monaco-editor/esm/vs/basic-languages/markdown/markdown.contribution'
import 'monaco-editor/esm/vs/basic-languages/python/python.contribution'
import 'monaco-editor/esm/vs/basic-languages/go/go.contribution'
import 'monaco-editor/esm/vs/basic-languages/rust/rust.contribution'
import 'monaco-editor/esm/vs/basic-languages/java/java.contribution'
import 'monaco-editor/esm/vs/basic-languages/cpp/cpp.contribution'
import 'monaco-editor/esm/vs/basic-languages/csharp/csharp.contribution'
import 'monaco-editor/esm/vs/basic-languages/php/php.contribution'
import 'monaco-editor/esm/vs/basic-languages/ruby/ruby.contribution'
import 'monaco-editor/esm/vs/basic-languages/shell/shell.contribution'
import 'monaco-editor/esm/vs/basic-languages/powershell/powershell.contribution'
import 'monaco-editor/esm/vs/basic-languages/yaml/yaml.contribution'
import 'monaco-editor/esm/vs/basic-languages/sql/sql.contribution'
import 'monaco-editor/esm/vs/basic-languages/xml/xml.contribution'
import 'monaco-editor/esm/vs/basic-languages/dockerfile/dockerfile.contribution'
import 'monaco-editor/esm/vs/basic-languages/ini/ini.contribution'

// Only the core editor worker (links, word ranges); no language-service workers.
self.MonacoEnvironment = { getWorker: () => new EditorWorker() }

// JSON has no Monarch grammar in basic-languages; JS tokenizing reads it well.
const LANG: Record<string, string> = { json: 'javascript', jsonc: 'javascript', json5: 'javascript', toml: 'ini', env: 'ini', mjs: 'javascript', cjs: 'javascript', mts: 'typescript', cts: 'typescript' }

const PALETTE = {
  dark: { kw: 'c792ea', str: 'a5d6a7', num: 'f7b267', com: '6a737d', type: '7cc7ff', fn: '82aaff', tag: 'ff8f8f', attr: 'ffcb6b', op: '89ddff' },
  light: { kw: '8a3ffc', str: '2e7d32', num: 'b35900', com: '8a8f98', type: '0064b5', fn: '3b5bdb', tag: 'c62828', attr: '9a6700', op: '0277bd' },
}

const hex = (v: string, fallback: string) => {
  const s = v.trim()
  if (/^#[0-9a-f]{6}$/i.test(s)) return s
  if (/^#[0-9a-f]{3}$/i.test(s)) return '#' + [...s.slice(1)].map((c) => c + c).join('')
  return fallback
}

/** (Re)defines our theme from the live CSS tokens and returns its name. */
export function applyTheme(): string {
  const mode = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'
  const css = getComputedStyle(document.documentElement)
  const tok = (name: string, fb: string) => hex(css.getPropertyValue(name), fb)
  const bg = tok('--bg-app', mode === 'dark' ? '#1a1a1a' : '#f5f5f6')
  const fg = tok('--text-1', mode === 'dark' ? '#e6e6e6' : '#1a1a1a')
  const c = PALETTE[mode]
  const name = `ow-${mode}`
  monaco.editor.defineTheme(name, {
    base: mode === 'dark' ? 'vs-dark' : 'vs',
    inherit: true,
    rules: [
      { token: '', foreground: fg.slice(1) },
      { token: 'keyword', foreground: c.kw },
      { token: 'string', foreground: c.str },
      { token: 'number', foreground: c.num },
      { token: 'comment', foreground: c.com, fontStyle: 'italic' },
      { token: 'type', foreground: c.type },
      { token: 'type.identifier', foreground: c.type },
      { token: 'identifier.function', foreground: c.fn },
      { token: 'tag', foreground: c.tag },
      { token: 'metatag', foreground: c.tag },
      { token: 'attribute.name', foreground: c.attr },
      { token: 'attribute.value', foreground: c.str },
      { token: 'key', foreground: c.attr },
      { token: 'delimiter', foreground: c.op },
      { token: 'operator', foreground: c.op },
      { token: 'regexp', foreground: c.num },
    ],
    colors: {
      'editor.background': bg,
      'editor.foreground': fg,
      'editorLineNumber.foreground': tok('--text-4', '#6a6a6a'),
      'editorLineNumber.activeForeground': tok('--text-2', fg),
      'editor.lineHighlightBackground': tok('--hover', bg),
      'editor.lineHighlightBorder': '#00000000',
      'editor.selectionBackground': tok('--accent', '#007cf7') + '40',
      'editor.inactiveSelectionBackground': tok('--accent', '#007cf7') + '24',
      'editorGutter.background': bg,
      'minimap.background': bg,
      'scrollbar.shadow': '#00000000',
    },
  })
  return name
}

export type ViewerViewport = {
  visibleLines?: [number, number]
  selection?: { startLine: number; startCol: number; endLine: number; endCol: number; text?: string }
}

/** Editing: `onDirty` when the text leaves or comes back to the saved one (undo counts), `onSave` on Ctrl/Cmd+S. */
export type EditHooks = { onDirty(dirty: boolean): void; onSave(): void; onChange(): void }

/** One editor in `el` (read-only unless `edit`); returns its handle. */
export function mountViewer(el: HTMLElement, path: string, text: string, wrap: boolean, onViewport?: (v: ViewerViewport) => void, edit?: EditHooks) {
  const ext = path.split('.').pop()?.toLowerCase() ?? ''
  const base = path.split(/[\\/]/).pop()?.toLowerCase() ?? ''
  const uri = monaco.Uri.file('/ow-preview/' + Math.random().toString(36).slice(2) + '/' + (LANG[ext] ? `f.${ext}` : base || 'file'))
  const model = monaco.editor.createModel(text, LANG[ext] ?? (base === 'dockerfile' ? 'dockerfile' : undefined), uri)
  const editor = monaco.editor.create(el, {
    model,
    theme: applyTheme(),
    readOnly: !edit,
    domReadOnly: !edit,
    automaticLayout: true,
    fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim() || 'monospace',
    fontSize: 13,
    lineHeight: 20,
    minimap: { enabled: model.getLineCount() > 200, renderCharacters: false, scale: 1 },
    wordWrap: wrap ? 'on' : 'off',
    renderLineHighlight: 'line',
    scrollBeyondLastLine: false,
    smoothScrolling: false,
    cursorBlinking: 'solid',
    contextmenu: false,
    folding: true,
    glyphMargin: false,
    padding: { top: 8, bottom: 8 },
    overviewRulerBorder: false,
    hideCursorInOverviewRuler: true,
    stickyScroll: { enabled: false },
    scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10, useShadows: false },
  })
  const emitViewport = () => {
    if (!onViewport) return
    const ranges = editor.getVisibleRanges()
    const first = ranges[0]
    const last = ranges.at(-1)
    const visibleLines: [number, number] | undefined = first && last ? [first.startLineNumber, last.endLineNumber] : undefined
    const sel = editor.getSelection()
    let selection: ViewerViewport['selection']
    if (sel && !sel.isEmpty()) {
      const selectedText = model.getValueInRange(sel)
      selection = {
        startLine: sel.startLineNumber,
        startCol: sel.startColumn,
        endLine: sel.endLineNumber,
        endCol: sel.endColumn,
        ...(selectedText ? { text: selectedText.slice(0, 500) } : {}),
      }
    }
    onViewport({ ...(visibleLines ? { visibleLines } : {}), ...(selection ? { selection } : {}) })
  }
  const d1 = onViewport ? editor.onDidScrollChange(emitViewport) : null
  const d2 = onViewport ? editor.onDidChangeCursorSelection(emitViewport) : null
  if (onViewport) emitViewport()
  // Dirty = another version than the saved one; Monaco's alternative version id comes back to it on undo.
  let clean = model.getAlternativeVersionId()
  let dirty = false
  const sync = () => {
    const d = model.getAlternativeVersionId() !== clean
    if (d !== dirty) (dirty = d), edit?.onDirty(d)
  }
  const d3 = edit ? model.onDidChangeContent(() => (sync(), edit.onChange())) : null
  if (edit) editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => edit.onSave())
  const obs = new MutationObserver(() => monaco.editor.setTheme(applyTheme()))
  obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style', 'class'] })
  return {
    wrap: (on: boolean) => editor.updateOptions({ wordWrap: on ? 'on' : 'off' }),
    /** The text now and its version (a save marks that version clean, even if typing went on meanwhile). */
    value: () => ({ text: model.getValue(), v: model.getAlternativeVersionId() }),
    dirty: () => dirty,
    saved: (v: number) => ((clean = v), sync()),
    /** Unsaved text kept from an earlier visit: applied as one edit, so it is dirty and undo goes back to the disk's text. */
    restore: (t: string) => void model.pushEditOperations([], [{ range: model.getFullModelRange(), text: t }], () => null),
    revealLine: (line: number) => {
      const clamped = Math.max(1, Math.min(model.getLineCount(), Math.floor(line)))
      editor.revealLineInCenter(clamped)
      editor.setPosition({ lineNumber: clamped, column: 1 })
      editor.focus()
    },
    focus: () => editor.focus(),
    dispose: () => { d1?.dispose(); d2?.dispose(); d3?.dispose(); obs.disconnect(); editor.dispose(); model.dispose() },
  }
}
export type EditorHandle = ReturnType<typeof mountViewer>
