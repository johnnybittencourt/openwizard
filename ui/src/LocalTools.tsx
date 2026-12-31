// "Abrir em" (an editor or the folder in the file manager) and the local web servers, for the thread details card and the
// header's "..." menu. Both ask the engine on demand, when the card or the menu opens: nothing polls.
import { useEffect, useState } from 'react'
import { enc, getJson, postJson } from './engine.js'
import { useT } from './i18n.js'
import { ExternalLinkIcon, FolderIcon, GlobeIcon, RefreshIcon, TerminalIcon } from './icons.js'
import { openBrowserTab } from './panelStore.js'
import { toast } from './store.js'

export type Editor = { id: string; label: string }
type Server = { port: number; url: string; name: string | null; by?: { conversationId: string; title: string } }
type Row = 'td-row' | 'menu-item'

let editorsKnown: Editor[] | null = null // which editors a computer has changes with an install, not within a session
/** The editors on this computer (null while asking); the file manager is always offered besides. */
export function useEditors(): Editor[] | null {
  const [list, setList] = useState(editorsKnown)
  useEffect(() => {
    if (editorsKnown) return
    let live = true
    void getJson<{ editors: Editor[] }>('/api/editors').then((r) => {
      if (!live) return
      editorsKnown = r.body?.editors ?? []
      setList(editorsKnown)
    })
    return () => void (live = false)
  }, [])
  return list
}

export async function openIn(convId: string, editor: string, done: () => void): Promise<void> {
  done()
  const r = await postJson(`/api/conversations/${enc(convId)}/open`, { editor })
  if (!r.body) toast({ code: r.code ?? 'offline', error: r.code ?? 'offline' })
}

/** One row per editor found, then the folder itself. */
export function OpenInList({ convId, row, close }: { convId: string; row: Row; close(): void }) {
  const t = useT()
  const editors = useEditors()
  if (!editors) return <p className="git-muted git-pad">{t('common.loading')}</p>
  const items = [...editors.map((e) => ({ id: e.id, label: t('td.openInApp', { app: e.label }), icon: <TerminalIcon size={14} /> })), { id: 'files', label: t('td.openFolder'), icon: <FolderIcon size={14} /> }]
  return (
    <>
      {items.map((x) => (
        <button key={x.id} type="button" className={`${row} td-open`} data-testid={`open-in-${x.id}`} role={row === 'menu-item' ? 'menuitem' : undefined} onClick={() => void openIn(convId, x.id, close)}>
          {x.icon}<span className={row === 'td-row' ? 'td-text' : undefined}>{x.label}</span>
        </button>
      ))}
    </>
  )
}

/** The local web servers (a dev server the agent or the person started), each opening in the Navegador tab; Atualizar asks again. */
export function ServerList({ convId, row, close }: { convId: string; row: Row; close(): void }) {
  const t = useT()
  const [list, setList] = useState<Server[] | null>(null)
  const [n, setN] = useState(0)
  useEffect(() => {
    let live = true
    setList(null)
    void getJson<{ servers: Server[] }>('/api/servers').then((r) => live && setList(r.body?.servers ?? []))
    return () => void (live = false)
  }, [n])
  const go = (s: Server) => {
    close()
    if (!window.desktop?.browserCdp || !openBrowserTab(convId, s.url)) window.open(s.url, '_blank', 'noopener,noreferrer')
  }
  const stop = async (s: Server) => {
    const r = await postJson('/api/servers/stop', { port: s.port })
    if (!r.body) toast({ code: r.code ?? 'offline', error: r.code ?? 'offline' })
    setN((x) => x + 1)
  }
  return (
    <>
      {list === null && <p className="git-muted git-pad">{t('td.serversLoading')}</p>}
      {list?.length === 0 && <p className="git-muted git-pad" data-testid="servers-none">{t('td.serversNone')}</p>}
      {list?.map((s) => {
        const note = !s.by ? row === 'td-row' && s.name : s.by.conversationId === convId ? t('td.serverMine') : t('td.serverOther', { chat: s.by.title })
        return (
          <div key={s.port} className="td-server">
            <button type="button" className={`${row} td-open`} data-testid="local-server" role={row === 'menu-item' ? 'menuitem' : undefined} title={note ? `${s.url}\n${note}` : s.url} onClick={() => go(s)}>
              <GlobeIcon size={14} />
              <span className="td-text"><span>localhost:{s.port}</span>{note && <span className="git-muted">{note}</span>}</span>
              <ExternalLinkIcon size={12} />
            </button>
            {s.by && (
              <button type="button" className="btn" data-testid="server-stop" role={row === 'menu-item' ? 'menuitem' : undefined} aria-label={`${t('td.serverStop')} localhost:${s.port}`} title={t('td.serverStopHint', { port: s.port })} onClick={() => void stop(s)}>
                {t('td.serverStop')}
              </button>
            )}
          </div>
        )
      })}
      <button type="button" className={`${row} td-open`} data-testid="servers-refresh" role={row === 'menu-item' ? 'menuitem' : undefined} onClick={() => setN(n + 1)}>
        <RefreshIcon size={14} /><span className={row === 'td-row' ? 'td-text' : undefined}>{t('td.serversRefresh')}</span>
      </button>
    </>
  )
}
