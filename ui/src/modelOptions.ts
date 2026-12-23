// Model names and choices of one provider, for the team's selects.
import { pickerModels } from '../../shared/modelPrefs.js'
import type { ProviderId, ProviderModelView, ProviderStatus } from '../../shared/views.js'
import type { SelectOption } from './SelectMenu.js'

const CLAUDE_FALLBACK_MODELS: readonly string[] = ['sonnet', 'opus', 'haiku']

export function displayModelName(provider: ProviderId, raw: string, fallback: string, live?: readonly ProviderModelView[]): string {
  const trimmed = raw.trim()
  if (!trimmed) return fallback
  const found = live?.find((m) => m.id === trimmed)
  if (found) return found.name
  const tail = trimmed.split('/').pop() || trimmed
  return provider === 'claude' && /^[a-z]+$/.test(tail) ? tail.charAt(0).toUpperCase() + tail.slice(1) : tail
}

export function buildModelOptions(
  provider: ProviderId,
  providerStatus: ProviderStatus | undefined,
  defaultLabel: string,
  extraIds: readonly (string | null | undefined)[],
): SelectOption[] {
  const live = pickerModels(providerStatus?.models, providerStatus?.modelPrefs)
  const seen = new Set<string>([''])
  const opts: SelectOption[] = [{ value: '', label: defaultLabel }]
  const push = (id: string, label?: string) => {
    const trimmed = id.trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    opts.push({ value: trimmed, label: label || displayModelName(provider, trimmed, trimmed, providerStatus?.models) })
  }
  if (live && live.length > 0) {
    for (const m of live) push(m.id, m.name)
  } else if (provider === 'claude') {
    for (const id of CLAUDE_FALLBACK_MODELS) push(id)
  }
  for (const id of extraIds) {
    if (id) push(id)
  }
  return opts
}
