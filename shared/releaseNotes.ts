// What the update pill shows of a release: the notes the updater hands over (GitHub's release body, as markdown or HTML)
// boiled down to a few plain lines, and where the full release lives. Pure.
export type ReleaseNotes = { items: string[]; omitted: number }

const MAX_ITEMS = 8
const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' }

/** Bullet lines (markdown "- x" / "* x", or HTML <li>) as plain text, at most 8; else the first lines of text. `omitted` counts the rest. */
export function parseReleaseNotes(raw: string | null | undefined): ReleaseNotes {
  if (!raw) return { items: [], omitted: 0 }
  const plain = (s: string) => s.replace(/<[^>]*>/g, '').replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (m) => ENTITIES[m] ?? m)
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[*_`]{1,3}/g, '').replace(/\s+/g, ' ').trim()
  const html = raw.match(/<li[^>]*>[\s\S]*?(?=<\/li>|<li[\s>]|$)/gi)?.map((m) => plain(m)) ?? []
  const bullets = html.length ? html : raw.split(/\r?\n/).filter((l) => /^\s*[-*+]\s+\S/.test(l)).map((l) => plain(l.replace(/^\s*[-*+]\s+/, '')))
  const all = (bullets.length ? bullets : raw.split(/\r?\n|<br\s*\/?>|<\/p>/i).map(plain).filter((l) => l && !/^#+\s/.test(l))).filter(Boolean)
  return { items: all.slice(0, MAX_ITEMS).map((s) => (s.length > 200 ? `${s.slice(0, 199)}…` : s)), omitted: Math.max(0, all.length - MAX_ITEMS) }
}

/** The project's releases on GitHub. Never one version's page: a small fix may reach people as an update only. */
export const releaseUrl = (repo: { owner: string; repo: string }): string => `https://github.com/${repo.owner}/${repo.repo}/releases`

/** The updater's notes in any of its shapes (a string, or a list of { version, note }) as one string, cut to `max` characters. */
export function notesText(raw: unknown, max = 16_000): string {
  const text = typeof raw === 'string' ? raw
    : Array.isArray(raw) ? raw.map((n) => (n && typeof n === 'object' && typeof (n as { note?: unknown }).note === 'string' ? (n as { note: string }).note : '')).filter(Boolean).join('\n')
    : ''
  return text.slice(0, max)
}

export interface EmbeddedReleaseEntry {
  readonly en: string
  readonly 'pt-BR': string
  readonly releasedAt?: string
}

/**
 * Release notes embedded in the app so people updating from an older app (e.g. 1.0.19 -> 1.1.0)
 * still see "What's new" on first launch even when the previous updater did not save notes.
 */
export const EMBEDDED_RELEASE_NOTES: Readonly<Record<string, EmbeddedReleaseEntry>> = {
  '1.1.3': {
    en: [
      '### New',
      '- Share a project on your own network: turn on Allow on my network and send the invite. The link opens the app straight on that project, and only that one.',
      '- Shared chats show who wrote each message: the project owner or a guest, by name.',
      '- Bots working at the same time stay out of each other\'s way: a coordinator can give each task its own copy of the project and bring the work together at the end.',
      '- When two AIs share a folder, the second one is told who is there and which files they changed. If both change the same file, the chat warns you.',
      '- Find what was said: Ctrl+K now also searches inside the text of your chats, accents or not, and opens the chat at that point.',
      '### Improved',
      '- Your AIs sort what they remember on their own: what is about you counts in every project, what is about the work stays in its project. What was already saved stays as it was.',
      '- A big task no longer floods the chat: its steps are one line that says what is being done now and sums it up at the end. Click it to see them all.',
      '- Back to my projects takes you from a shared project to your own in one click.',
      '- Your name is now on the sharing screen, and guests see the change right away.',
      '- File search works in very large projects, skips what Git ignores and no longer holds the app while it looks.',
      '- Your data is safer: if the database is damaged, the app opens with the newest good copy and says which one; restoring a copy is all or nothing; the daily copy is made even with the app always open.',
      '- The app comes back by itself if its engine stops, and closing asks first while an AI is working.',
      '- A project whose folder moved can be pointed at the new one, or taken off the list, in Settings > Projects.',
      '- Long chats are lighter: a new message reads only what the AI has not seen, and old internal records no longer pile up.',
      '### Fixed',
      '- A guest no longer sees the folder of the shared project.',
      '- When a bot writes its answer and calls another one on the same line, the other one now replies.',
      "- A guest who calls a bot with @ now gets that bot's answer.",
      "- A guest's AI that goes offline or runs out of quota no longer pauses your own AIs of the same kind, nor the other way round. The chat says what happened, and you can send again.",
      '- A bot a guest lends keeps its own instructions, and no longer mentions tools it does not have.',
      '- A message you approve still goes to the bot the guest called with @.',
      '- Pressing Stop on a coordinator also stops the tasks it delegated.',
      '- A delegated answer is no longer lost when the AI that asked gives up waiting, and the coordinator is told when a task fails.',
      '- A key typed in the message box never approves a request, and a question from the AI waits until you stop typing.',
      '- The chat stays where you are reading while the AI writes and when older messages load.',
      '- Each account keeps its own usage. Changing account or signing in again counts from the next message, and waiting messages go out when the limit ends.',
      '- In a project inside a bigger repository, files open and save in the right place. Merging a pull request stops if it changed after you saw it.',
      '- Replies survive a full disk and closing the app.',
      '- Claude, Codex, OpenCode, Antigravity and ACP reliability: new Claude limit messages and full non-streaming replies are handled cleanly; Codex keeps unread follow-up messages on Stop and avoids duplicate text on reconnect; OpenCode keeps working through compaction and shows failed commands accurately; Antigravity and ACP separate paragraphs across thoughts, report errors and usage, and warn when the step limit is hit or the chosen model is refused.',
      '- Connectors: local npx connectors resolve reliably inside chats, OAuth sign-in adapts to server grant types and scopes, and token refreshes retry after a brief network drop.',
      '- Security: sharing was reviewed before this release. A guest\'s request no longer reaches the owner\'s browser, panel, terminal, notepad or connectors (and can only propose project notes and cards), a command an AI runs with the app\'s terminal on Windows no longer picks up a program planted in the project folder, and nobody on the network can close the app.',
      '- Security: paying (including card fields and Enter), sending or deleting on a page always asks. An AI that hands work to one with more access asks you first. Automatic Git fetches, views, worktrees and submodules never run programs named in a repository\'s own config, backups erase secrets before reaching a synced folder, and folder trust also covers OpenCode and Gemini.',
    ].join('\n'),
    'pt-BR': [
      '### Novidades',
      '- Compartilhe um projeto na sua própria rede: ligue Permitir na minha rede e mande o convite. O link abre o app direto naquele projeto, e só nele.',
      '- Os chats compartilhados mostram quem escreveu cada mensagem: o dono do projeto ou um convidado, pelo nome.',
      '- Bots que trabalham ao mesmo tempo não se atrapalham: o coordenador pode dar a cada tarefa a própria cópia do projeto e juntar tudo no final.',
      '- Quando duas IAs dividem uma pasta, a segunda fica sabendo quem está lá e quais arquivos mudou. Se as duas mudam o mesmo arquivo, o chat avisa.',
      '- Ache o que foi dito: o Ctrl+K agora também busca dentro do texto dos chats, com ou sem acento, e abre o chat naquele ponto.',
      '### Melhorias',
      '- Suas IAs separam sozinhas o que lembram: o que é sobre você vale em todos os projetos, e o que é do trabalho fica no projeto. O que já estava salvo continua como estava.',
      '- Uma tarefa grande não enche mais o chat: os passos viram uma linha só, que diz o que está sendo feito e resume no final. Clique para ver todos.',
      '- Voltar aos meus projetos leva do projeto compartilhado para os seus em um clique.',
      '- Seu nome agora fica na tela de compartilhar, e os convidados veem a mudança na hora.',
      '- A busca de arquivos funciona em projetos muito grandes, pula o que o Git ignora e não segura mais o app enquanto procura.',
      '- Seus dados mais protegidos: se o banco estragar, o app abre com a cópia boa mais nova e diz qual é; restaurar uma cópia é tudo ou nada; a cópia diária é feita mesmo com o app sempre aberto.',
      '- O app volta sozinho se o motor parar, e fechar pergunta antes quando uma IA está trabalhando.',
      '- Um projeto que mudou de pasta pode ser apontado para a nova, ou sair da lista, em Configurações > Projetos.',
      '- Chats longos mais leves: uma mensagem nova lê só o que a IA ainda não viu, e registros internos antigos não se acumulam mais.',
      '### Correções',
      '- Quem é convidado não vê mais a pasta do projeto compartilhado.',
      '- Quando um bot responde e chama outro na mesma linha, o outro agora responde.',
      '- O convidado que chama um bot com @ recebe a resposta desse bot.',
      '- A IA de um convidado que sai do ar ou fica sem cota não pausa mais as suas IAs do mesmo tipo, nem o contrário. O chat diz o que aconteceu, e você pode enviar de novo.',
      '- O bot que um convidado empresta mantém as próprias instruções e não cita mais ferramentas que não tem.',
      '- A mensagem que você aprova continua indo para o bot que o convidado chamou com @.',
      '- Apertar Parar no coordenador também para as tarefas que ele delegou.',
      '- A resposta de uma tarefa delegada não se perde mais quando a IA que pediu desiste de esperar, e o coordenador fica sabendo quando uma tarefa falha.',
      '- Uma tecla digitada na caixa de mensagem nunca aprova um pedido, e uma pergunta da IA espera você parar de digitar.',
      '- O chat fica onde você está lendo enquanto a IA escreve e quando mensagens antigas carregam.',
      '- Cada conta mantém o próprio uso. Trocar de conta ou entrar de novo vale a partir da próxima mensagem, e as mensagens em espera saem quando o limite acaba.',
      '- Em um projeto dentro de um repositório maior, os arquivos abrem e salvam no lugar certo. Juntar um pull request para se ele mudou depois que você viu.',
      '- As respostas sobrevivem a um disco cheio e ao fechar do app.',
      '- Confiabilidade de Claude, Codex, OpenCode, Antigravity e ACP: novos avisos de limite do Claude e respostas fora de streaming funcionam corretamente; o Codex preserva mensagens pendentes ao apertar Parar e evita texto duplicado na reconexão; o OpenCode segue trabalhando durante a compactação e marca comandos que falharam; Antigravity e ACP separam parágrafos entre pensamentos, mostram falhas e uso, e avisam quando o limite de etapas é atingido ou o modelo escolhido é recusado.',
      '- Conectores: conectores locais via npx resolvem o binário corretamente no chat, o login OAuth respeita escopos e tipos suportados pelo serviço e a renovação de token tenta de novo após queda de rede.',
      '- Segurança: o compartilhamento passou por revisão antes desta versão. O pedido de um convidado não chega mais ao navegador, ao painel, ao terminal, ao bloco de notas nem aos conectores do dono (e só pode propor notas e cartões do projeto), um comando que a IA roda no terminal do app no Windows não usa mais um programa plantado na pasta do projeto e ninguém na rede consegue fechar o app.',
      '- Segurança: pagar (inclusive campos de cartão e Enter), enviar ou apagar em uma página sempre pergunta. Uma IA que passa trabalho para outra com mais acesso pergunta a você antes. Buscas automáticas, visualizações, worktrees e submódulos do Git não rodam programas citados na configuração do repositório, cópias de segurança apagam segredos antes de ir para a pasta sincronizada e a pergunta sobre a pasta também vale para OpenCode e Gemini.',
    ].join('\n'),
  },
  '1.1.1': {
    en: [
      '### Fixed',
      '- What an AI types into a page (a password, a code) is no longer kept in the history, and what was kept is erased.',
      '- When an AI reads a page and it redirects to another site, the app asks before opening that site.',
      "- An AI only reaches its own project: no other project's chats, terminal, mail or notes, and it can no longer change agents.",
      '- A command that only reads asks first when a link leads out of the folder or the Git settings of the project run a program.',
      '- A chat keeps its own AI and model after the app restarts, also when a bot answered first.',
      '- Allowing a site in the browser no longer freezes the app.',
      '- Leaving a routine right after editing it no longer loses the last change, and Run now uses what you just wrote and says when the routine is busy.',
      '- A team that still lists a removed AI can be changed again.',
      '- Electron projects started by the AI open normally.',
      '- Restore points work as soon as Git is installed or the folder gets its own repository, without restarting the app.',
    ].join('\n'),
    'pt-BR': [
      '### Correções',
      '- O que a IA digita em uma página (uma senha, um código) não fica mais no histórico, e o que tinha ficado é apagado.',
      '- Quando a IA lê uma página e ela leva a outro site, o app pergunta antes de abrir esse site.',
      '- Uma IA só alcança o próprio projeto: nada de chats, terminal, e-mail ou notas de outros projetos, e ela não muda mais agentes.',
      '- Um comando que só lê pergunta antes quando um atalho leva para fora da pasta ou a configuração Git do projeto roda um programa.',
      '- O chat mantém a própria IA e o modelo ao reabrir o app, mesmo quando um bot respondeu primeiro.',
      '- Permitir um site no navegador não trava mais o app.',
      '- Sair de uma rotina logo depois de editar não perde a última mudança, e Rodar agora usa o que você acabou de escrever e avisa se a rotina está ocupada.',
      '- Uma equipe que ainda tem uma IA removida volta a aceitar mudanças.',
      '- Projetos Electron iniciados pela IA abrem normalmente.',
      '- Os pontos de restauração funcionam assim que o Git é instalado ou a pasta ganha o próprio repositório, sem reiniciar o app.',
    ].join('\n'),
  },
  '1.1.0': {
    en: [
      '### New',
      '- Bots with a name and a role that hand work to each other in the same chat, alone or as a team.',
      '- Second brain: notes, a connected graph and a board that your AIs read and keep up to date.',
      '- Scheduled routines, with steps you draw as a flow and approvals along the way.',
      '- Claude, Codex, Antigravity and OpenCode side by side, and switching AI in the middle of a chat.',
      '- A browser inside the app that the AI can use while you keep typing.',
      '### Improved',
      '- Your chats, projects and notes from 1.0 come along automatically.',
      '- A new look, your own themes, and a faster app.',
      '### Fixed',
      '- Reaching a plan limit no longer stops the chat: continue with another AI from where you were.',
    ].join('\n'),
    'pt-BR': [
      '### Novidades',
      '- Bots com nome e função que passam trabalho uns aos outros no mesmo chat, sozinhos ou em equipe.',
      '- Segundo cérebro: notas, um grafo ligado e um quadro que suas IAs leem e mantêm em dia.',
      '- Rotinas agendadas, com passos que você desenha em um fluxo e aprovações no caminho.',
      '- Claude, Codex, Antigravity e OpenCode lado a lado, e troca de IA no meio do chat.',
      '- Um navegador dentro do app que a IA usa enquanto você continua digitando.',
      '### Melhorias',
      '- Seus chats, projetos e notas da 1.0 vêm junto automaticamente.',
      '- Visual novo, temas seus e um app mais rápido.',
      '### Correções',
      '- Chegar ao limite do plano não para mais o chat: continue com outra IA de onde estava.',
    ].join('\n'),
  },
}

/** Embedded release notes for a final version (e.g. "1.1.0"), in the app language. `firstTime`: someone who never saw any
 *  (coming from 1.0) gets the big news of x.y.0, not the last fixes. */
export function embeddedReleaseNotes(
  version: string,
  lang: 'en' | 'pt-BR',
  firstTime = false,
): { version: string; notes: string; releasedAt?: string } | null {
  const clean = version.trim().replace(/^v/i, '')
  const entry = (firstTime ? EMBEDDED_RELEASE_NOTES[clean.replace(/\.\d+$/, '.0')] : undefined) ?? EMBEDDED_RELEASE_NOTES[clean]
  if (!entry) return null
  return {
    version: clean,
    notes: entry[lang],
    ...(entry.releasedAt ? { releasedAt: entry.releasedAt } : {}),
  }
}
