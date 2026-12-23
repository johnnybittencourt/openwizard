// The skills the composer's menus list: asked of the engine when a "/" or "$" menu first opens, kept for 30 s per
// conversation (or per agent and project, for a draft), so typing never waits on the disk.
import { useEffect, useState } from 'react'
import type { SlashSkill } from '../../shared/chat/slash.js'
import { enc, getJson } from './engine.js'

const TTL_MS = 30_000
const cache = new Map<string, { at: number; skills: SlashSkill[] }>()

/** Skills for a conversation, or for a draft's agent and project; empty until loaded, and while `on` is false. */
export function useSkills(target: { convId: string } | { agentId: string; projectId: string | null } | null, on: boolean): SlashSkill[] {
  const url = !target ? null : 'convId' in target ? `/api/conversations/${enc(target.convId)}/skills` : `/api/skills?agent=${enc(target.agentId)}${target.projectId ? `&project=${enc(target.projectId)}` : ''}`
  const [got, setGot] = useState<{ url: string; skills: SlashSkill[] } | null>(null)
  useEffect(() => {
    if (!on || !url) return
    const hit = cache.get(url)
    if (hit && Date.now() - hit.at < TTL_MS) return setGot({ url, skills: hit.skills })
    let live = true
    void getJson<{ skills: SlashSkill[] }>(url).then((r) => {
      const skills = r.body?.skills ?? []
      if (r.body) cache.set(url, { at: Date.now(), skills })
      if (live) setGot({ url, skills })
    })
    return () => void (live = false)
  }, [on, url])
  return got && got.url === url ? got.skills : []
}
