// A provider's model list as the person arranged it: what its CLI reports, plus own models, minus the ones hidden, in their order.
import type { ModelPrefs, ProviderModelView } from './views.js'

export type ListedModel = ProviderModelView & { custom?: true; hidden?: true }

const byOrder = <T extends { id: string }>(list: T[], order: readonly string[]): T[] => {
  const at = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length)
  return list.map((m, i) => [m, i] as const).sort((a, b) => at(a[0].id) - at(b[0].id) || a[1] - b[1]).map(([m]) => m)
}

/** Every model with its state (the Settings list): built-in ones, then own ones, in the saved order. */
export function listModels(live: readonly ProviderModelView[] | undefined, prefs: ModelPrefs): ListedModel[] {
  const own = prefs.custom.filter((c) => !live?.some((m) => m.id === c.id))
  return byOrder<ListedModel>([
    ...(live ?? []).map((m): ListedModel => (prefs.hidden.includes(m.id) ? { ...m, hidden: true } : m)),
    ...own.map((c): ListedModel => ({ id: c.id, name: c.name, custom: true })),
  ], prefs.order)
}

/** What the model picker offers: own models always, built-in ones unless hidden. */
export const pickerModels = (live: readonly ProviderModelView[] | undefined, prefs: ModelPrefs | undefined): ProviderModelView[] | undefined => {
  if (!prefs) return live ? [...live] : undefined
  const out = listModels(live, prefs).filter((m) => !m.hidden).map(({ id, name, description, efforts, defaultEffort }): ProviderModelView => ({
    id, name, ...(description && { description }), ...(efforts !== undefined && { efforts }), ...(defaultEffort !== undefined && { defaultEffort }),
  }))
  return out.length ? out : undefined
}

/** The saved order after moving one model a place up (-1) or down (1) in the list as shown. */
export function moveModel(shown: readonly string[], id: string, dir: -1 | 1): string[] {
  const i = shown.indexOf(id), j = i + dir
  if (i < 0 || j < 0 || j >= shown.length) return [...shown]
  const next = [...shown]
  next[i] = shown[j]!
  next[j] = id
  return next
}

/** Why an own model cannot be added, or null: no slug, one the CLI already lists, or one already saved. */
export function customModelProblem(slug: string, live: readonly ProviderModelView[] | undefined, prefs: ModelPrefs): 'empty' | 'builtin' | 'saved' | null {
  const id = slug.trim()
  return !id ? 'empty' : live?.some((m) => m.id === id) ? 'builtin' : prefs.custom.some((c) => c.id === id) ? 'saved' : null
}
