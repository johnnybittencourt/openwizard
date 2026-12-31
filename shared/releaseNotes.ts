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
  '1.1.5': {
    en: [
      '### Improved',
      '- The warning about two AIs in the same file now also counts what they change through terminal commands. When it is not clear who made a change, it names no one.',
      '- You can pick the language on the first screen, and the first-use texts are simpler.',
      '- The sharing page is shorter, and still shows the safety notes when you create a share.',
      '### Fixed',
      '- The app runs on a newer base (Electron 45) with the latest security fixes. We recommend updating.',
      '- An AI can take a screenshot of the app\'s browser also with the panel closed, or with the window covered or minimized.',
      '- Recording a page open in the panel works again.',
      '- When you open a folder, the window starts at the last place you used.',
      '- When you connect a service, there is a single Cancel button while the app waits for the sign-in.',
      '### Good to know',
      '- On a Mac, this version needs macOS 13 or newer. macOS 12 stays on 1.1.4.',
    ].join('\n'),
    'pt-BR': [
      '### Melhorado',
      '- O aviso de duas IAs no mesmo arquivo agora também conta o que elas mudam por comandos de terminal. Na dúvida sobre quem mudou, ele não aponta ninguém.',
      '- O idioma pode ser escolhido já na primeira tela, e os textos do primeiro uso ficaram mais simples.',
      '- A página de compartilhamento ficou mais curta, sem esconder os avisos de segurança ao criar um compartilhamento.',
      '### Corrigido',
      '- O programa roda sobre uma base mais nova (Electron 45), com as correções de segurança mais recentes. Recomendamos atualizar.',
      '- Uma IA consegue tirar print do navegador do app também com o painel fechado, ou com a janela coberta ou minimizada.',
      '- Gravar uma página aberta no painel volta a funcionar.',
      '- Ao abrir uma pasta, a janela começa no último lugar que você usou.',
      '- Ao conectar um serviço, há um só botão Cancelar enquanto o app espera o login.',
      '### Bom saber',
      '- No Mac, esta versão precisa do macOS 13 ou mais novo. Quem está no macOS 12 continua na 1.1.4.',
    ].join('\n'),
  },
  '1.1.4': {
    en: [
      '### New',
      '- In a shared project, whoever can chat also creates and edits Second Brain notes and Kanban cards, and everyone sees it right away. People who can only view still only read, and deleting stays with the owner.',
      '- When two people change the same note or the same field of a card, the app shows both texts and you choose which one stays.',
      '- Ask in a chat for a bot to do something or keep watch: the AI makes a real bot, with skills, that shows in Bots and in the project. If it has to watch, it makes the routine too, and the result comes to the chat where you asked.',
      '- The Second Brain fills itself in: when work ends and the AI took no note, the app keeps in the project\'s log what was done, decided and dropped. New chats start out knowing it. Notes do not use your plan, and you can turn them off in **Settings > Chats > Memory**.',
      '- Ten new connectors, with sign-in in the browser: monday.com, PostHog, Neon, Datadog, Make, Pipedrive, Typeform, Evernote, Wix and Granola.',
      '- When two AIs edit the same file at the same time, both chats and their Kanban cards say so. Changes made by terminal commands are not covered yet.',
      '- When an AI hands out a task, what the task asks you now shows in the chat that handed it out, so you can answer without opening it.',
      '- Go on by itself when the pull request changes: when a check fails, a conflict shows up or someone reviews, the chat\'s AI goes back to work. You turn it on per chat, it uses your AI, and it pauses after a few times without you.',
      '- A routine can run a command of yours first and call the AI only when there is something to do.',
      '- When a connector needs your OK, an answer or a link opened, it shows as a card in the chat (Claude and Codex).',
      '- If a message looks like it holds a key or password, the app asks before sending it. You can always send it.',
      '- A local server an AI started keeps running while the chat is idle. You see it in the "..." menu, with a Stop button.',
      '### Improved',
      '- Before an AI brings one of your bots with more access into the project, or makes a routine that runs with more access, the app asks for your approval.',
      '- Plan usage at the bottom comes faster and also updates during long answers, for Claude, Codex and Antigravity. The last number shows as soon as the app opens, and there is a **Refresh** button. OpenCode Go subscribers now see theirs too.',
      '- The Kanban opens about three times faster with many cards.',
      '- In sharing, a guest does not see deleted notes or old versions that look like they hold a password, and only the owner answers what the app asks on their behalf.',
      '- The Kanban fits the screen, also in the side panel: each column scrolls by itself, and Done shows only the newest cards, with a button to see all.',
      '- A card linked to a chat shows how it is doing: working, waiting for you, no signal, stopped with an error, at the usage limit or ready to review.',
      '- The Bots page has separate tabs: **Your bots**, **Channels** and **Gallery**. With many bots, you can search and filter by project.',
      '- Keep awake works inside OpenWizard on Windows, with no other program. By default, the screen stays on while an AI works.',
      '- A connector says beforehand when the service needs something from you, such as a plan or an administrator\'s approval, and says in plain words why a sign-in was refused.',
      '- Shared projects notice a connection that died and come back by themselves, and so do the AIs a guest lends.',
      '- On a guest\'s request, Gemini and Qwen now also leave out the connectors set up in the AI itself. Some AIs, such as Antigravity, Cursor and Copilot, have no way to do that, so read what they ask before you allow it.',
      '- Removing a guest, leaving or ending a share now says what happens: what was waiting is cancelled, and an answer in progress finishes.',
      '- With several AIs at work in one chat, the working mark and Stop follow all of them.',
      '- A task a bot handed out shows under the bot\'s chat in the sidebar, whichever AI does it.',
      '- Saved keys, connectors and notes survive a power cut. If a file does not open, the app keeps it and tells you.',
      '- The working copy of an old chat is made again when you write in it, and cleanup never deletes commits that exist only there.',
      '### Fixed',
      '- Connector sign-in follows each service\'s rules better, such as Miro, Supabase and Calendly, and lasts longer when the service offers it.',
      '- The automatic checks of Claude no longer touch the sign-in while an answer is in progress.',
      '- In the changes view, a file no longer stays stuck on "loading" when the computer is busy.',
      '- Idle AIs close even when the computer is busy.',
      '- The backup no longer fails because of a file that only looks like a database, such as Windows\' Thumbs.db.',
      '- Math formulas show with all their own letters.',
      '- An AI that waits for a task or for another bot is always told how it ended, also after a restart or when an AI was archived.',
      '- Send now on a bot that another bot called no longer leaves the first one without its answer.',
      '- Archiving a chat no longer loses what one bot had asked another.',
      '- Resume queue frees every AI of the chat, not only the main one.',
      '- Closing a chat while Claude renews its sign-in no longer signs you out.',
      '- Microsoft 365 and other connectors no longer lose their sign-in when two things renew it at once, and signing out stays signed out.',
      '- An API key you took out no longer comes back after a restart when the disk was full.',
      '- Joining a shared project again no longer leaves your old name in the list, and another computer cannot make the app forget a project you joined.',
      '- Routines keep their times when the computer\'s clock goes back, and one waiting for a limit no longer holds the daily backup.',
      '- Going back in a chat leaves the files alone when the chat has changed folder since.',
      '- Restoring a copy made on another computer finds its attachments and chat folders.',
      '- The daily backup no longer asks for more free space than it needs when its folder is on another drive.',
      '- A newer update no longer takes the place of one already waiting for the restart.',
    ].join('\n'),
    'pt-BR': [
      '### Novidades',
      '- Em um projeto compartilhado, quem pode conversar também cria e edita notas do Segundo Cérebro e cartões do Kanban, e todos veem na hora. Quem só pode ver continua só lendo, e excluir continua com o dono.',
      '- Se duas pessoas mudam a mesma nota ou o mesmo campo de um cartão, o app mostra os dois textos e você escolhe qual fica.',
      '- Peça no chat um bot para fazer algo ou ficar de olho: a IA cria um bot de verdade, já com habilidades, que aparece em Bots e no projeto. Se precisar vigiar, ela cria a rotina junto, e o resultado chega no chat em que você pediu.',
      '- O Segundo Cérebro se preenche sozinho: quando um trabalho termina e a IA não anotou, o app guarda no diário do projeto o que foi feito, decidido e descartado. Chats novos já começam sabendo disso. Anotar não gasta seu plano, e dá para desligar em **Configurações > Chats > Memória**.',
      '- Dez conectores novos, com login pelo navegador: monday.com, PostHog, Neon, Datadog, Make, Pipedrive, Typeform, Evernote, Wix e Granola.',
      '- Quando duas IAs editam o mesmo arquivo ao mesmo tempo, os dois chats e os cartões do Kanban avisam. Mudanças feitas por comandos de terminal ainda não entram nesse aviso.',
      '- Quando uma IA passa uma tarefa, o que a tarefa pergunta aparece no chat que a passou, e você responde sem precisar abri-la.',
      '- Continuar sozinho quando o pull request mudar: se uma verificação falha, surge um conflito ou alguém revisa, a IA do chat volta ao trabalho. Você liga em cada chat, isso usa a sua IA, e ela pausa depois de algumas vezes sem você.',
      '- Uma rotina pode rodar antes um comando seu e só chamar a IA quando houver algo a fazer.',
      '- Quando um conector precisa da sua confirmação, de uma resposta ou de um link aberto, isso aparece como um cartão no chat (Claude e Codex).',
      '- Se uma mensagem parece ter uma chave ou senha, o app pergunta antes de enviar. Você sempre pode enviar.',
      '- Um servidor local que a IA ligou continua rodando com o chat parado. Ele aparece no menu "...", com um botão Parar.',
      '### Melhorias',
      '- Antes de uma IA trazer para o projeto um bot seu com mais acesso, ou de criar uma rotina que rode com mais acesso, o app pede a sua aprovação.',
      '- O consumo do plano no rodapé chega mais rápido e se atualiza também durante respostas longas, no Claude, no Codex e no Antigravity. O último número aparece assim que o app abre, e há um botão **Atualizar**. Quem assina o OpenCode Go também passa a ver o dele.',
      '- O Kanban abre cerca de três vezes mais rápido com muitos cartões.',
      '- No compartilhamento, um convidado não vê notas apagadas nem versões antigas que pareçam ter senha, e só o dono responde ao que o app pede em nome dele.',
      '- O Kanban cabe na tela, também no painel lateral: cada coluna rola sozinha, e Concluído mostra só os cartões mais novos, com um botão para ver todos.',
      '- O cartão ligado a um chat mostra como ele está: trabalhando, esperando você, sem sinal, parou com erro, no limite de uso ou pronto para revisar.',
      '- A página Bots tem abas separadas: **Seus bots**, **Canais** e **Galeria**. Com muitos bots, dá para buscar e filtrar por projeto.',
      '- Não dormir funciona por dentro do OpenWizard no Windows, sem outro programa. Por padrão, a tela fica ligada enquanto uma IA trabalha.',
      '- O conector avisa antes quando o serviço precisa de algo seu, como um plano ou a liberação do administrador, e diz em palavras simples por que um login foi recusado.',
      '- Os projetos compartilhados percebem uma conexão que caiu e voltam sozinhos, e as IAs que um convidado empresta também.',
      '- No pedido de um convidado, o Gemini e o Qwen agora também deixam de fora os conectores configurados na própria IA. Algumas IAs, como Antigravity, Cursor e Copilot, não têm como fazer isso, então leia o que elas pedem antes de permitir.',
      '- Tirar um convidado, sair ou encerrar um compartilhamento agora diz o que acontece: o que estava esperando é cancelado, e uma resposta em andamento termina.',
      '- Com várias IAs trabalhando no mesmo chat, o sinal de trabalho e o Parar acompanham todas.',
      '- Uma tarefa que um bot passou aparece na lateral embaixo do chat do bot, seja qual for a IA que a faz.',
      '- Chaves, conectores e notas salvos resistem a uma queda de energia. Se um arquivo não abrir, o app o guarda e avisa você.',
      '- A cópia de trabalho de um chat antigo é refeita quando você escreve nele, e a limpeza nunca apaga commits que só existem ali.',
      '### Correções',
      '- O login dos conectores segue melhor as regras de cada serviço, como Miro, Supabase e Calendly, e dura mais quando o serviço oferece.',
      '- As checagens automáticas do Claude não mexem mais no login enquanto uma resposta está em andamento.',
      '- Na tela de mudanças, um arquivo não fica mais preso em "carregando" quando o computador está ocupado.',
      '- IAs paradas fecham mesmo com o computador ocupado.',
      '- A cópia de segurança não falha mais por causa de um arquivo que só parece banco de dados, como o Thumbs.db do Windows.',
      '- Fórmulas matemáticas aparecem com todas as letras próprias.',
      '- Uma IA que espera uma tarefa ou outro bot sempre fica sabendo como terminou, também depois de reiniciar ou quando uma IA foi arquivada.',
      '- Enviar agora para um bot que outro bot chamou não deixa mais o primeiro sem a resposta.',
      '- Arquivar um chat não perde mais o que um bot tinha pedido a outro.',
      '- Retomar fila libera todas as IAs do chat, não só a principal.',
      '- Fechar um chat enquanto o Claude renova o login não tira mais você da conta.',
      '- O Microsoft 365 e outros conectores não perdem mais o login quando duas coisas o renovam ao mesmo tempo, e quem sai continua fora.',
      '- Uma chave de API que você tirou não volta mais depois de reiniciar quando o disco estava cheio.',
      '- Entrar de novo em um projeto compartilhado não deixa mais o seu nome antigo na lista, e outro computador não consegue fazer o app esquecer um projeto em que você entrou.',
      '- As rotinas mantêm os horários quando o relógio do computador volta, e uma que espera um limite não segura mais a cópia diária.',
      '- Voltar um chat não mexe nos arquivos quando ele mudou de pasta desde então.',
      '- Restaurar uma cópia feita em outro computador encontra os anexos e as pastas dos chats.',
      '- A cópia diária não pede mais espaço livre do que precisa quando a pasta dela fica em outro disco.',
      '- Uma atualização mais nova não toma mais o lugar de uma que já espera o reinício.',
    ].join('\n'),
  },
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
