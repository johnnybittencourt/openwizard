// Texts the engine writes for the agent. pt is the source of truth; en must have every key.
// agent.*: text the engine writes into what the agent receives (never shown as UI).
export const pt = {
  'agent.attachments': 'Anexos (abra se precisar):',
} as const

export const en: { [K in keyof typeof pt]: string } = {
  'agent.attachments': 'Attachments (open them if you need to):',
}
