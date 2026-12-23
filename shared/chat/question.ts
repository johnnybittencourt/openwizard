// Pure helpers for parsing and ordering structured question options (e.g. "(Recommended)" / "(Recomendado)").

const RECOMMENDED_SUFFIX = /\s*\(\s*(?:recommended|recomendado)\s*\)\s*$/i

const DESTRUCTIVE_RE = /(?:^|[^\p{L}\p{N}_])(?:apagar|excluir|deletar|remover|delete|drop|destruir|sobrescrever|overwrite|force)(?:$|[^\p{L}\p{N}_])/iu

export type RecommendedResult = {
  label: string
  recommended: boolean
}

export type OrderedOption<T extends { label: string }> = {
  option: T
  rawLabel: string
  label: string
  recommended: boolean
  destructive: boolean
}

/** Letter badge for a 0-based displayed option index: 0 -> 'A', 1 -> 'B', ... */
export function optionLetter(index: number): string {
  return index >= 0 && index < 26 ? String.fromCharCode(65 + index) : ''
}

/** True when an option label clearly describes a destructive action. */
export function isDestructiveOption(label: string): boolean {
  return DESTRUCTIVE_RE.test(label)
}

/** Strips a trailing "(Recommended)" or "(Recomendado)" (case-insensitive, optional surrounding spaces). */
export function recommendedOf(raw: string): RecommendedResult {
  const m = RECOMMENDED_SUFFIX.exec(raw)
  if (!m) return { label: raw, recommended: false }
  return { label: raw.slice(0, m.index).trim(), recommended: true }
}

/** Parses each option and moves recommended ones first while preserving relative order. */
export function orderOptions<T extends { label: string }>(options: readonly T[]): OrderedOption<T>[] {
  const parsed = options.map((option): OrderedOption<T> => {
    const { label, recommended } = recommendedOf(option.label)
    return { option, rawLabel: option.label, label, recommended, destructive: isDestructiveOption(label) }
  })
  return [
    ...parsed.filter((o) => o.recommended),
    ...parsed.filter((o) => !o.recommended),
  ]
}
