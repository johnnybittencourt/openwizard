// Configurações → Aparência: a drawing of the app itself, painted with a theme's own tokens, with the light/dark/system choice
// on top and the accent below, and beside it the themes in two lists (one for the dark, one for the light), each row a strip
// of that theme's colours. Pointing at or focusing a row shows it in the drawing; choosing it applies it to that mode.
// Themes of one's own are kept in this browser (prefs.ts) and download as a file the list's foot reads back.
import { useId, useRef, useState, type CSSProperties } from 'react'
import { parseThemes, themeFile, type Theme } from '../../shared/themeFile.js'
import { Pop } from './App.js'
import { Head, Modal } from './CommitDialog.js'
import { useT } from './i18n.js'
import { ArrowUpIcon, CheckIcon, CopyIcon, DownloadIcon, FolderIcon, MoonIcon, MoreIcon, PencilIcon, PlusIcon, RobotIcon, SunIcon, TrashIcon } from './icons.js'
import { removeCustomTheme, saveCustomTheme, setAccent, setColorTheme, setTheme, usePrefs, type ThemeSource } from './prefs.js'
import { moveFocus } from './SelectMenu.js'
import { Segmented, Switch } from './Settings.js'
import { ACCENTS, EDIT_KEYS, editableOf, freshThemeId, themeName, themesFor, tokensFor, tokensFromEdit, type EditColors, type EditKey, type Mode } from './themes.js'

const SCHEMES: ThemeSource[] = ['system', 'light', 'dark']
const MODES = ['dark', 'light'] as const

/** The app in small: chats, a bot's answer with its change, the message box. data-theme brings the mode's base tokens. */
function ThemePreview({ mode, style }: { mode: Mode; style: CSSProperties }) {
  const t = useT()
  return (
    <div className="tm-app" data-theme={mode} style={style} aria-hidden="true">
      <div className="tm-side">
        <b>OpenWizard</b>
        <span data-on="">{t('sp.th.demo.chat1')}</span>
        <span>{t('sp.th.demo.chat2')}</span>
        <span>{t('sp.th.demo.chat3')}</span>
      </div>
      <div className="tm-chat">
        <p className="tm-ask">{t('sp.th.demo.ask')}</p>
        <p className="tm-bot"><RobotIcon size={13} />Lia</p>
        <p>{t('sp.th.demo.reply')} <a>login.css</a></p>
        <div className="tm-diff">
          <code data-del="">- width: 480px;</code>
          <code data-add="">+ width: min(480px, 100%);</code>
        </div>
        <p className="tm-ask">{t('sp.th.demo.next')}</p>
        <div className="tm-box"><span>{t('sp.th.demo.box')}</span><i><ArrowUpIcon size={12} /></i></div>
      </div>
    </div>
  )
}

type Editing = { theme: Theme | undefined; id: string | null /* null: a new theme */; name: string }

export function ThemeStudio() {
  const t = useT()
  const prefs = usePrefs()
  const [editing, setEditing] = useState<Editing | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [look, setLook] = useState<{ mode: Mode; id: string } | null>(null) // the row pointed at or focused
  const file = useRef<HTMLInputElement>(null)
  const listId = useId()
  const lists = { dark: themesFor('dark', prefs.customThemes), light: themesFor('light', prefs.customThemes) }
  const pickedId = (mode: Mode) => (mode === 'dark' ? prefs.themeDark : prefs.themeLight)
  const find = (mode: Mode, id: string) => lists[mode].find((th) => th.id === id)
  const paint = (mode: Mode, id: string) => tokensFor(mode, id, prefs.accent, prefs.customThemes) as CSSProperties
  const seen = look && find(look.mode, look.id) // gone when the theme was just removed
  const mode = look && seen ? look.mode : prefs.resolvedTheme
  const shown = seen ?? find(mode, pickedId(mode)) ?? lists[mode][0]!
  const importFile = async (f: File | undefined) => {
    if (!f) return
    let raw: unknown = null
    try {
      raw = JSON.parse(await f.text())
    } catch {} // not JSON: the message below
    const found = parseThemes(raw, freshThemeId)
    if (!found.length) return setErr(t('sp.th.badFile'))
    setErr(null)
    for (const th of found) saveCustomTheme(th)
  }
  const download = (th: Theme) => {
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([themeFile(th)], { type: 'application/json' }))
    a.download = `${th.name.replace(/[^\p{L}\p{N}-]+/gu, '-').toLowerCase() || 'tema'}.json`
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 0)
  }
  const actions = (th: Theme, name: string) => [
    { id: 'dup', label: t('sp.th.duplicate', { name }), icon: <CopyIcon size={14} />, run: () => setEditing({ theme: th, id: null, name: t('sp.th.copyName', { name }) }) },
    ...(th.custom ? [
      { id: 'edit', label: t('sp.th.edit', { name }), icon: <PencilIcon size={14} />, run: () => setEditing({ theme: th, id: th.id, name }) },
      { id: 'download', label: t('sp.th.download', { name }), icon: <DownloadIcon size={14} />, run: () => download(th) },
      { id: 'remove', label: t('sp.th.remove', { name }), icon: <TrashIcon size={14} />, run: () => confirm(t('sp.th.removeAsk', { name })) && removeCustomTheme(th.id) },
    ] : []),
  ]
  return (
    <section className="tm" data-section="themes">
      <div className="tm-board">
        <div className="tm-stage">
          <div className="tm-bar" data-search-target="scheme">
            <Segmented<ThemeSource> name="theme" title={t('sp.sec.scheme')} value={prefs.theme} onChange={setTheme} options={SCHEMES}
              label={(o) => t(`theme.${o}`)} hint={(o) => t(`theme.${o}Desc`)} />
            <span className="tm-shown" data-testid="theme-shown">{themeName(t, shown)}</span>
          </div>
          <ThemePreview mode={mode} style={paint(mode, shown.id)} />
          <div className="tm-accent" data-search-target="accent" role="group" aria-label={t('th.accent')}>
            <span className="tm-accent-name">{t('th.accent')}</span>
            <div className="th-accents">
              <button type="button" className="th-swatch th-auto" aria-pressed={!prefs.accent} onClick={() => setAccent(null)}>{t('th.accentTheme')}</button>
              {ACCENTS.map((a) => (
                <button key={a} type="button" className="th-swatch" aria-pressed={prefs.accent === a} aria-label={a} style={{ background: a }} onClick={() => setAccent(a)} />
              ))}
              <label className="th-swatch th-custom" title={t('th.accentCustom')}>
                <input type="color" value={prefs.accent ?? '#007cf7'} onChange={(e) => setAccent(e.target.value)} aria-label={t('th.accentCustom')} />
                <PlusIcon size={12} />
              </label>
            </div>
          </div>
        </div>
        <div className="tm-side-list" data-search-target="themes">
          <h3 className="sr-only">{t('sp.th.title')}</h3>
          <div className="tm-lists" data-testid="theme-list" onPointerLeave={() => setLook(null)}
            onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && setLook(null)}>
            {MODES.map((m) => (
              <div key={m}>
                <h4 id={`${listId}-${m}`} className="tm-when">
                  {m === 'dark' ? <MoonIcon size={13} /> : <SunIcon size={13} />}{t(m === 'dark' ? 'sp.th.whenDark' : 'sp.th.whenLight')}
                  {m === prefs.resolvedTheme && <span className="tm-now">{t('sp.th.now')}</span>}
                </h4>
                <ul className="tm-rows" aria-labelledby={`${listId}-${m}`}>
                  {lists[m].map((th) => {
                    const name = themeName(t, th)
                    const on = pickedId(m) === th.id
                    const see = () => setLook({ mode: m, id: th.id })
                    return (
                      <li key={th.id} className="tm-row" data-testid={`theme-card-${th.id}`} data-on={on || undefined} onPointerEnter={see} onFocus={see}>
                        <button type="button" className="tm-pick" title={name} aria-pressed={on} aria-label={t(m === 'dark' ? 'sp.th.useDark' : 'sp.th.useLight', { name })}
                          data-testid={`theme-${m}-${th.id}`} onClick={() => setColorTheme(m, th.id)}>
                          <span className="tm-strip" data-theme={m} style={paint(m, th.id)} aria-hidden="true"><i /><i /><i /><i /><i /></span>
                          <span className="tm-name">{name}</span>
                          {on && <CheckIcon size={14} />}
                        </button>
                        <Pop className="icon-btn tm-more" label={t('sp.th.more', { name })} align="right" width={240} button={<MoreIcon size={14} />}>
                          {(close) => (
                            <div className="menu" role="menu" onKeyDown={(e) => moveFocus(e, '[role="menuitem"]')}>
                              {actions(th, name).map((a, i) => (
                                <button key={a.id} type="button" role="menuitem" className="menu-item" autoFocus={!i} data-testid={`theme-${a.id}-${th.id}`}
                                  onClick={() => (close(), a.run())}>{a.icon}<span className="menu-label">{a.label}</span></button>
                              ))}
                            </div>
                          )}
                        </Pop>
                      </li>
                    )
                  })}
                </ul>
              </div>
            ))}
          </div>
          <div className="tm-foot">
            {err && <p className="pop-error" role="alert">{err}</p>}
            <button type="button" className="tm-foot-btn" data-testid="theme-create"
              onClick={() => { const th = find(prefs.resolvedTheme, pickedId(prefs.resolvedTheme)); setEditing({ theme: th, id: null, name: t('sp.th.newName') }) }}>
              <PlusIcon size={14} />{t('sp.th.create')}
            </button>
            <button type="button" className="tm-foot-btn" data-testid="theme-add" onClick={() => file.current?.click()}>
              <FolderIcon size={14} />{t('sp.th.add')}
            </button>
            <input ref={file} type="file" accept=".json,application/json" hidden onChange={(e) => (void importFile(e.target.files?.[0]), (e.target.value = ''))} />
          </div>
        </div>
      </div>
      {editing && <ThemeEditor key={editing.id ?? 'new'} editing={editing} onClose={() => setEditing(null)} />}
    </section>
  )
}

const COLOR_LABEL: Record<EditKey, 'sp.th.c.bg' | 'sp.th.c.frame' | 'sp.th.c.surface' | 'sp.th.c.text' | 'sp.th.c.accent'> = {
  '--bg-app': 'sp.th.c.bg', '--bg-frame': 'sp.th.c.frame', '--surface': 'sp.th.c.surface', '--text': 'sp.th.c.text', '--accent': 'sp.th.c.accent',
}

/** Novo tema / Duplicar / Editar: a name, and five colours for each mode the theme has. */
function ThemeEditor({ editing, onClose }: { editing: Editing; onClose(): void }) {
  const t = useT()
  const titleId = useId()
  const seed = editing.theme
  const [name, setName] = useState(editing.name)
  const [modes, setModes] = useState<Record<Mode, boolean>>({ dark: !seed || !!seed.dark, light: !seed || !!seed.light })
  const [colors, setColors] = useState<Record<Mode, EditColors>>({ dark: editableOf('dark', seed), light: editableOf('light', seed) })
  const ok = name.trim() && (modes.dark || modes.light)
  const save = () => {
    if (!ok) return
    saveCustomTheme({ id: editing.id ?? freshThemeId(), name: name.trim().slice(0, 40), custom: true,
      ...(modes.dark ? { dark: tokensFromEdit(colors.dark) } : {}), ...(modes.light ? { light: tokensFromEdit(colors.light) } : {}) })
    onClose()
  }
  return (
    <Modal testid="theme-editor" labelledBy={titleId} onClose={onClose} className="th-editor">
      <form className="git-dialog-box" onSubmit={(e) => (e.preventDefault(), save())}>
        <Head id={titleId} title={t(editing.id ? 'sp.th.editTitle' : 'sp.th.create')} onClose={onClose} />
        <label className="field">
          <span className="row-title">{t('sp.th.name')}</span>
          <input className="set-text th-editor-name" data-testid="theme-editor-name" value={name} maxLength={40} autoFocus onChange={(e) => setName(e.target.value)} />
        </label>
        <div className="th-editor-modes">
          {(['light', 'dark'] as const).map((m) => (
            <fieldset key={m} className="th-editor-mode" disabled={!modes[m]} data-off={!modes[m] || undefined}>
              <legend className="th-editor-legend">
                <span>{t(`theme.${m}`)}</span>
                <Switch testid={`theme-editor-${m}`} label={t('sp.th.includeMode', { mode: t(`theme.${m}`) })} on={modes[m]}
                  onChange={(v) => setModes({ ...modes, [m]: v })} />
              </legend>
              {EDIT_KEYS.map((k) => (
                <label key={k} className="th-editor-color">
                  <span className="th-editor-chip" style={{ background: colors[m][k] }}>
                    <input type="color" value={colors[m][k]} aria-label={`${t(COLOR_LABEL[k])} · ${t(`theme.${m}`)}`}
                      onChange={(e) => setColors({ ...colors, [m]: { ...colors[m], [k]: e.target.value } })} />
                  </span>
                  <span>{t(COLOR_LABEL[k])}</span>
                  <code className="th-editor-hex">{colors[m][k]}</code>
                </label>
              ))}
            </fieldset>
          ))}
        </div>
        {!(modes.dark || modes.light) && <p className="pop-error" role="alert">{t('sp.th.needMode')}</p>}
        <div className="git-dialog-foot">
          <button type="button" className="btn" onClick={onClose}>{t('common.cancel')}</button>
          <button type="submit" className="btn primary" data-testid="theme-editor-save" disabled={!ok}>{t('common.save')}</button>
        </div>
      </form>
    </Modal>
  )
}
