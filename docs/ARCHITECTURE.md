# Arquitetura

Estado da etapa E3 (trabalho à vista) sobre a E2 (chat do dia a dia), a E1 (motor que não perde nada) e a E0 (fundação). Cada etapa seguinte acrescenta o que traz de volta.

## Pastas

| Pasta | O quê |
|---|---|
| `engine/` | Motor em Node (TypeScript, ESM). Módulos nas seções [Motor do E1](#motor-do-e1) e [Motor do E3](#motor-do-e3). `engine/testbin/` guarda o `gh` falso dos testes. |
| `engine/providers/` | Adaptadores das CLIs (`claude.ts`, `codex.ts` + `codex-protocol.ts` gerado, `opencode.ts`, `acp.ts` para Gemini, `openai.ts`, `jsonrpc.ts` comum), registro (`index.ts`) e o provedor falso: `recording.ts` (formato das gravações e limpeza de dados pessoais), `fake-cli.ts` (finge ser a CLI por stdio), `fake-http.ts` (finge ser o servidor HTTP da CLI), `recordings/` (gravações reais, já limpas). |
| `engine/fixtures/` | Bancos e eventos antigos que a versão nova precisa ler (só se acrescenta): `schema-v1.sql`, `schema-v2.sql` (banco do E1), `schema-v3.sql` (banco do E2), `events-v2.jsonl`, `events-v3.jsonl`. |
| `shared/` | O que motor e interface usam: `brand.json` (identidade), `i18n/` (catálogo pt-BR/en; textos do E2 em `i18n/e2/` e do E3 em `i18n/e3/`, um arquivo por parte; uma chave nunca aparece em dois arquivos), `views.ts` (tudo o que a API e o SSE mostram: visões, estados, eventos, limites) e `chat/` (lógica pura do chat). Nada em `shared/` usa tipos do Node. |
| `ui/` | Interface em React + Vite. `src/prefs.ts` (tema, idioma, movimento), `src/theme.css` (tokens por papel), `src/shell.css` (layout), `public/fonts/` (Inter). |
| `desktop/` | Casca Electron em CommonJS: `main.cjs` (janela), `engine.cjs` (motor como processo filho), `access.cjs` (quem pode usar cada parte da ponte), `preload.cjs` (ponte mínima), `launch.cjs` (`npm run desktop`). |
| `tests/` | Testes que não moram ao lado do código e os passeios da interface (`tests/ui/smoke.cjs`, `smoke-e2.cjs`, `smoke-e3.cjs`). |
| `scripts/record-cli.mjs`, `scripts/record/` | Grava uma sessão real de uma CLI para o provedor falso, com os argumentos de produção importados de `dist/`. |
| `scripts/live-e2.mjs`, `scripts/live-e3.mjs` | Provas ao vivo opcionais no login da pessoa, com trava de gasto ([TESTING](TESTING.md)). |
| `scripts/codex-types.mjs` | Gera `engine/providers/codex-protocol.ts` a partir do `codex app-server generate-ts`. |

`tsconfig.json` compila `engine/`, `shared/` e `tests/*.ts` para `dist/`; `vite build` gera `dist/ui`.

## Motor

- Escuta só em `127.0.0.1` (`OPENWIZARD_PORT`, padrão 4420; `0` = porta livre) e imprime uma linha `listening http://127.0.0.1:<porta>` quando está pronto.
- `GET /api/health` devolve `{ "ok": true, "version": "<versão>" }`. O resto é a interface de `dist/ui`, com volta para `index.html` em caminhos sem extensão.
- Recusa `Host` diferente de `127.0.0.1:<porta>` ou `localhost:<porta>` (DNS rebinding) e manda CSP restrita (`default-src 'self'`).
- SQLite em WAL com `user_version` como versão do esquema. Migrações só acrescentam; a abertura é segura com dois processos na mesma pasta (o app e um `npm start`).

## Motor do E1

Os agentes rodam nas CLIs da própria pessoa (Claude, Codex, opencode, Gemini por ACP, qualquer servidor OpenAI-compatível). O motor é dono do estado; as CLIs só recebem uma mensagem por vez e emitem eventos.

```
UI ──POST /api/commands──▶ store.command ─┐            ┌─▶ SSE (/api/events lê a tabela events após cada commit)
                                          ├─ 1 tx ─────┤
CLI ──evento──▶ runtime ──Facts──▶ store ─┘            └─▶ onCommit: pump() (agenda) + worker (efeitos)
                    ▲                                                    │
                    └──────── adaptador (open/send/interrupt/answer) ◀───┘
```

| Módulo | Faz |
|---|---|
| `model.ts` | Contrato: tipos de linhas, comandos, recibos, `Facts`, adaptador, tempos (`MS`), failpoints; reexporta `shared/views.ts` (visões, eventos, `MAX`). |
| `db.ts` | Migrações (só acrescentam), `synchronous=FULL`, `tx()` com ouvintes `onCommit`, `decodeEvent` (eventos antigos sempre legíveis). |
| `engine.ts` | Liga tudo: banco → lease → `recover()` → reaper → worker e `tick` de 1 s. `close()` e `abandon()`. |
| `store.ts` | Cada comando e cada fato em uma transação (projeções + eventos + recibo + efeitos); leituras `/api/state`, snapshot e uso. |
| `scheduler.ts` | `pump()`: pessoa primeiro, uma vez por conversa, vagas por agente, descansos, esperas e lotes. |
| `runtime.ts` | Sessões vivas, worker de efeitos (um por conversa, até 8), agregação de texto (100 ms / 8 KiB), vigia de silêncio (aviso em 90 s, `turn.quiet`), prazos, expiração de pedidos, fechar ocioso, chip de compactar. |
| `recovery.ts` | Lease (um motor por pasta de dados), `recover()` no boot e `onLost()`: a única leitura de "o processo sumiu sem fim". |
| `handoff.ts`, `failure.ts`, `usage.ts` | Funções puras: passagem de contexto orçada, classificação de falhas e descansos, linha de uso e preço (`shared/prices.json`). |
| `procs.ts`, `reaper.ts`, `redact.ts` | Achar CLIs e versões, ambiente limpo, spawn sem shell, matar árvore; o reaper; apagar segredos (`redact` nos dados, `forLog` em todo log, `hidePaths` no que outra pessoa lê). |
| `secretFile.ts` | Nossos segredos em repouso (tokens de conectores, chaves coladas, links em compartilhamentos alheios): só do dono, atômicos e lacrados (AES-256-GCM) com a chave que o app desktop guarda no chaveiro do sistema. |
| `api.ts`, `server.ts`, `main.ts` | HTTP em `127.0.0.1` (guarda de Host e Origin), SSE, busca, desligar limpo por SIGINT/SIGTERM ou fim do stdin. |
| `attachments.ts` | Upload em stream (tamanho, hash, parcial apagado), download sempre como anexo, lista, limpeza de 7 dias no boot. |
| `invariants.ts`, `testkit.ts` | Invariantes conferidos após cada passo dos testes; motor de teste com CLIs falsas, oráculo INLOG e quedas simuladas. |

**Uma entrega, do envio à resposta.**
1. `message.send` grava a mensagem e a entrega (`queued`) numa transação; `pump()` a move para `starting` com um efeito `startTurn`.
2. O worker reivindica o efeito (`claimStart`: turno `starting`, sessão, entrada orçada), abre ou reaproveita a CLI, grava `sends` (`markSent`) e escreve. A confirmação da CLI deixa turno e entrega `running`.
3. Texto chega agregado; ferramentas marcam o turno como "agiu"; pedidos de aprovação viram atenção pendente (esperam 24 h; as de dentro de uma ferramenta do app, 60 min).
4. Só o fim do provedor ou o vigia terminam o turno. Falha sem ter agido volta à fila, troca de provedor ou espera o descanso; turno que agiu nunca roda em outro modelo.

**Quedas.** Desligar limpo não grava fatos: turnos ativos ficam ativos e o próximo boot decide (ADR-036). O processo sumido sem fim passa pela mesma `onLost`. Um segundo motor na mesma pasta é recusado com a mensagem de `OPENWIZARD_HOME`.

**API (E1).** Toda rota `/api/*` exige `Authorization: Bearer <token>` do lançamento (ADR-039), senão 401. `POST /api/commands` (`{id, type, payload}` → `{receipt, replayed}`; 409 id reaproveitado, 400 comando inválido, 503 desligando), `GET /api/state`, `GET /api/conversations/:id?before=`, `GET /api/usage?days&tzOffsetMin`, `GET /api/events?conversation=` (SSE com `Last-Event-ID`; `event: reset` quando atrasado demais).

## Motor do E2

- **Apagar e limpar** (ADR-040): `message.delete`, `conversation.clear` e `message.restore` mexem só em `messages.deleted_batch`; toda leitura esconde o lote. Limpar grava `cleared_at`; o próximo envio aposenta as sessões abertas (`cleared`), e desfazer antes disso mantém a sessão.
- **Anexos** (ADR-041): `<dados>/attachments/<conversa>/<id>/<nome>`. `message.send {attachments}` liga quantos forem da mesma conversa, sem limite de total; o agente recebe os caminhos no fim do texto (`handoff.ts`, chave `agent.attachments`) e a pasta em `OpenOpts.attachDir`.
- **Ferramentas** (ADR-042): `Facts.tool` grava `tool_calls` (verbo, alvo e estatísticas por `shared/chat/tools.ts`; entrada e saída redigidas, 8 KiB); fim do turno marca as abertas como `cut`. `tool.changed` leva só a visão.
- **Projetos** (ADR-043): `project.create` liga a conversa à pasta dela ou abre uma pasta que já existe; `conversation.create {projectId}` trabalha na pasta do projeto.
- **Lidas:** `conversation.read {n}` só avança `read_n`. Não lidas = respostas de agente em texto, visíveis, com `n > read_n` (`countsAsUnread` em `shared/views.ts`, o mesmo critério em SQL).
- **Snapshot:** mensagens visíveis com anexos (a da pessoa diz o primeiro turno que a levou, `deliveredIn` de `deliveries.first_turn_id`: ela aparece logo antes dele, e uma repetição ou outro provedor fica depois), `turns` (um resumo por turno da página: âncora, contagens por verbo, falhas, recusas, `lastTextAt`, arquivos mudados), `tools` só de turnos ativos ou com falha, perguntas pendentes e as fechadas da página, `project`; a fila inclui entregas que falharam sem agir e não foram reenviadas.
- **Eventos novos:** `message.deleted`, `message.restored`, `project.changed`; visões antigas ganham os campos novos por upcaster em `db.ts`.

**API (E2).** `POST /api/attachments?conversation=&name=[&draft=1]` (binário; 411 sem tamanho, 413 acima de 500 MiB por arquivo ou 30 MiB por imagem, antes de ler), `GET /api/attachments/:id`, `GET /api/conversations/:id/attachments`, `GET /api/conversations/:id/search?q=&lang=` (texto como aparece, sem acento nem caixa, `shared/chat/find.ts`; até 1.000 ocorrências), `GET /api/turns/:id` (ferramentas e perguntas), `GET /api/turns/:id/tools/:toolId` (entrada e saída).


## Motor do E3

Trabalho à vista: guiar e enfileirar, pontos de volta por turno, voltar conversa e arquivos, Git do chat. Esquema 4 (uma migração nova; `engine/fixtures/schema-v3.sql` é o banco do E2 que a versão nova abre).

| Módulo | Faz |
|---|---|
| `store.ts` (`route()`) | Decide cada envio com o agente ocupado: fila, guiar nativo ou reiniciar (abaixo). Comandos novos da fila, da volta, da bifurcação e do worktree. |
| `scheduler.ts` | `pump()` com a ordem da fila (`front DESC, pos, rowid`), lotes só com o mesmo modo plano, linha em edição segura a fila, pasta em volta segura outras conversas que se sobrepõem. |
| `gitexec.ts` | O único jeito de rodar git: `createGit()` (sem shell, reaper, prazos, ambiente limpo, hooks desligados, caminhos literais), `repoOf()` (repositório ou repositório-sombra), travas por chave, `drain()` e `killAll()`. |
| `checkpoint.ts` | Fotos da pasta antes e depois de cada turno e depois de ferramentas que mexem para fora (ADR-045). |
| `diff.ts` | Rotas de diff por turno, ferramenta, conversa e não commitado; patch por arquivo; prévia de arquivo. |
| `rewind.ts` | Prévia e execução de "Editar a partir daqui" com arquivos, desfazer, escrita byte a byte (ADR-046). |
| `git.ts` | Estado do Git da conversa, commit, push, PR pelo `gh` (ADR-047). |
| `worktree.ts` | Cria o worktree de uma conversa nova (ADR-048). |
| `actions.ts` | Scripts do `package.json` rodados pelo gerenciador do lockfile, sem PTY (ADR-049). |
| `gitkit.ts`, `testbin/fake-gh.mjs` | Testes: repositórios temporários com Git isolado, origem nua local, comparação do estado do Git antes e depois; o `gh` falso. |
| `shared/chat/gitaction.ts`, `shared/chat/diff.ts` | Puros: o próximo passo do Git (13 linhas, a primeira que bate) e o parse do patch, dobras, árvore de arquivos e o texto dos comentários de linha. |

**Roteamento de um envio com o agente ocupado** (`route()`, ADR-044). A interface manda `message.send {mode}`: `steer` (Enter) ou `queue` (Ctrl/Cmd+Enter; o ajuste "Enter durante o trabalho" troca as teclas).
1. `queue`, ou o turno ativo não está `running`, não foi confirmado ou é de compactação → fica na fila (`pos = agora`).
2. Anexos, nota, ou modo plano diferente do turno → reinicia.
3. Provedor `native` (Codex), ou `tool` (Claude) com ferramenta aberta e nenhuma atenção pendente no turno → entrega `starting` + efeito de guiar no mesmo turno.
4. Senão → reinicia: a entrega vai para a frente da fila e o turno é interrompido com o motivo `steered`.

Se a CLI recusa ou descarta a linha (`steerRefused`), a entrega volta para a frente, presa como `steer_failed` (ou `stopped`, se a pessoa pediu para parar).

**Fila.** As entregas são a fila; `pos REAL` dá a ordem (mover = ponto médio entre vizinhas, renumera abaixo de 1e-6). Editar prende a linha (`editing`, 10 min) e **segura a fila da conversa** até salvar, cancelar ou expirar. Apagar esconde a mensagem e cancela a entrega; Desfazer (`delivery.restore`) recria na mesma posição e no mesmo modo. Parar segura a fila até a próxima mensagem da pessoa (E1) ou até **Retomar fila** (`queue.resume`). A ordem da fila é a do pedido que chega à CLI (`claimStart` ordena por `pos`) e sobrevive a reinício.

**Pontos de volta** (`checkpoint.ts`). Antes de cada turno (5 s de espera depois de pegar a trava), no fim dele e, agrupado, depois de ferramentas que mexem para fora. Cada foto: índice real copiado para um índice temporário, `add -A` com filtros, `write-tree`, `commit-tree` com identidade própria, `update-ref refs/openwizard/cp/<conversa>`. Bytes que diferem da forma limpa do Git ficam em `cp_raw`. Pasta sem Git usa um repositório nu em `<dados>/checkpoints/`. O fim do turno grava `turn_files` (o que o turno mudou) e os totais; no boot, uma foto `pending` sem envio vira `ok` com `after = before`, as outras `skipped/late`. Nenhuma foto falha um turno.

**Volta** (`rewind.ts`). `conversation.rewind {files:false}` esconde as mensagens desde a escolhida numa transação. Com arquivos, o comando grava a linha `checking` e o executor (uma conversa por vez, com a trava da pasta) faz: conferências (nada escrito) → foto de segurança → escreve só os caminhos dos turnos desfeitos com os bytes exatos (temporário + `rename`, apagar só arquivo ou link) → confere byte a byte → `rewindDone` (esconde, `cleared_at`, aviso `rewound`). Falha volta a partir da foto de segurança. `rewind.undo` recusa como a volta (`busy`, `rewinding`, `busy_folder`; fila esperando não impede), confere que cada arquivo é o que a volta escreveu, o que ia escrever ou a foto de segurança, e restaura a foto de segurança. No boot: `checking` vira `refused {interrupted}`, `restoring` e `undoing` continuam. Failpoints `cp.after_backup`, `rewind.mid_restore`, `rewind.before_done`.

**Executor do Git** (`gitexec.ts`). Toda chamada: `-c core.hooksPath=<dados>/empty-hooks -c core.fsmonitor=false -c gc.auto=0 -c core.longpaths=true -c core.quotepath=off --no-optional-locks`, saída `-z`, prazo e limite de bytes, ambiente sem `GIT_*` herdado (menos SSH, askpass e config global/sistema), `GIT_TERMINAL_PROMPT=0`, `GIT_LITERAL_PATHSPECS=1`, `LC_ALL=C`. Erros: `missing`, `timeout`, `untrusted`, `failed`. Travas: `cp:<common dir>` (fotos) e `root:<pasta>` (ações do Git e volta). O `idle()` do motor espera `drain()`; fechar chama `killAll()` e para as ações do projeto.

**Bifurcar** (`conversation.fork`): copia as mensagens visíveis até a escolhida (respostas com `turn_id = fork:<nova>:<antiga>`, arquivos dos anexos copiados), mesma pasta, agente, projeto e worktree; aviso `forked`. O primeiro envio leva a passagem de contexto orçada.

**Perguntas e plano.** Atenção `kind='question'` com `detail.questions` normalizado; `attention.answer {answers, attachments}` confere as respostas (ADR-051). `message.send {plan}` grava o modo na entrega e no turno; o Claude reabre com `--permission-mode plan` e o adaptador responde `ExitPlanMode` (ADR-050). Tarefas do agente (`turns.todos`, até 50) vêm do evento `todos` do provedor.

**Eventos novos:** `message.edited`, `checkpoint.changed`, `rewind.changed`, `action.changed` (só início e fim). Mudaram: `turn.changed` (+plan, todos), `delivery.changed` (+mode, pos, plan), `conversation.changed` (+worktree), `attention.changed` (+questions, answers), `message.deleted` (+fromN). Não há evento do Git: a interface relê o estado ao focar (10 s no mínimo entre leituras), em `checkpoint.changed` e depois das próprias ações.

**API (E3).** Todas atrás das mesmas guardas (Bearer, Host, Origin); POST com JSON de até 64 KiB.

| Rota | Faz |
|---|---|
| `GET /api/conversations/:id/diff?scope=turn\|tool\|conversation\|uncommitted&turn=&tool=` | Arquivos mudados (`DiffView`): status, linhas, blob, `notTracked` (grandes, com cara de segredo, ignorados pelo Git), `unavailable` com o motivo. |
| `GET /api/conversations/:id/diff/file?...&path=&full=1&ws=1` | Patch unificado de um arquivo (`PatchView`, corta em 1 MiB, 4 MiB com `full`); `ETag` pelos dois commits, 304 com `If-None-Match`. |
| `GET /api/conversations/:id/file?path=` | Prévia (`FileView`): caminho real dentro da pasta, até 1 MiB, binário recusado; `rev` = hash do conteúdo. |
| `POST /api/conversations/:id/file` | Salvar do editor `{ path, text, rev, force? }`: só arquivo de texto que já existe dentro da pasta, nunca segredo; 409 `conflict` se mudou no disco desde `rev`. |
| `GET /api/conversations/:id/rewind?messageId=` | Prévia da volta (`RewindPreview`): arquivos, não acompanhados, bloqueios. Não escreve nada (nem objetos). |
| `GET /api/conversations/:id/git[?files=1]` | `GitView` (ramo, remoto, à frente/atrás, LFS, `gh`, PR, ocupado); com `files=1`, cada caminho não commitado e se esta conversa o mudou. |
| `POST /api/conversations/:id/git/commit {paths, message}` | Commit só dos caminhos marcados (`--pathspec-from-file`, NUL). Erros `bad_path`, `busy_agent`, `git_busy`, `in_progress`, `no_identity`, `signing`. |
| `POST /api/conversations/:id/git/push {confirmDefault?}` | Push (ou `push -u origin HEAD`); `confirm_default` no ramo principal sem confirmar, `lfs` recusado; erros classificados pelo próprio Git. |
| `POST /api/conversations/:id/git/pr` | PR existente ou `gh pr create --fill --repo <dono/nome> --head <ramo>`; com `{ title, body?, base?, draft? }` (formulário do painel) usa esses campos, e numa origem GitLab conectada roda `glab mr create`. |
| `POST /api/conversations/:id/git/pr-draft` | O que o formulário abre: serviço, ramo, ramos de destino e o padrão; com `{ ai: true }`, título e descrição escritos pelo modelo do controle de versão. |
| `GET /api/projects/:id/git` | `{repo, branch, head7, unborn}` para o "Onde roda" do rascunho. |
| `POST /api/worktrees {projectId, conversationId, text}` | Cria (ou devolve, se já existe) o worktree: `{cwd, branch, base, deps}`; `no_commits` sem commit. |
| `GET /api/conversations/:id/actions` | Scripts e `install` com o estado de cada um (`ActionView`). |
| `POST /api/conversations/:id/actions/:name/run`, `.../stop` | Roda ou para uma ação (até 4 por conversa). |
| `GET /api/conversations/:id/actions/:name/output?after=` | Saída redigida do anel de 64 KiB: `{text, next}`. |

Comandos novos em `POST /api/commands`: `delivery.edit`, `delivery.move`, `delivery.steer`, `delivery.restore`, `queue.resume`, `conversation.rewind`, `rewind.undo`, `conversation.fork`; mudaram `message.send` (+`mode`, `plan`), `delivery.cancel` (+`batchId`), `delivery.resend` (copia o plano), `attention.answer` (+`answers`, `attachments`), `conversation.create` (+`worktree`), `settings.update` (+`worktreePrefix`). `turn.rewind` continua recusado.

## Interface

- Rotas por `location.hash`: `#/` (shell), `#/configuracoes/<aba>` (8 páginas com abas; a lista, as seções de cada aba e os endereços antigos ficam em `shared/settingsDefs.ts`; `rotinas` abre `#/rotinas`).
- E1: faixas calmas (versão da CLI não testada, turnos cortados no reinício), linha de descanso com "Voltar agora" e a lista de provedores, tudo lido de `/api/state` e atualizado pelo SSE.
- `<html>` leva `lang`, `data-theme` (tema resolvido), `data-theme-source` (a escolha) e `data-motion`. As escolhas ficam no `localStorage` (`openwizard.theme`, `.lang`, `.motion`) e mudam sem recarregar; "Sistema" segue o sistema ao vivo.
- Tokens por papel de cor nos dois temas (`tests/theme.test.ts` confere contraste e nomes).
- E3, no composer (de baixo para cima): a caixa (Enter guia, Ctrl/Cmd+Enter enfileira com o agente ocupado; Parar com a caixa vazia; chip Plano; "Onde roda" no rascunho de projeto Git; chips de comentário), o painel de perguntas, a bandeja da fila e a faixa de atividade (tarefas, subagentes, comandos, ações). Na linha do tempo: bolha "Guiou", linha de reinício, "Editar a partir daqui", "Bifurcar daqui", cartão do plano, cartão do worktree e a linha "Você voltou a conversa aqui". No painel: abas Mudanças (escopo, árvore, unificado ou lado a lado, revisado, comentário na linha, prévia do arquivo) e Terminal (saída das ações do projeto); "+" lista as abas. No cabeçalho: chip do Git e o botão do próximo passo, com o motivo quando não dá.
- Larguras: até 900 px só a conversa estreita (Mudanças fica ao lado até 600 px, no máximo metade da área; abaixo disso abre por cima, com "← Conversa"); abaixo de 600 px o trilho some e Configurações vai para o topo da lateral; até 480 px as colunas laterais abrem por cima do conteúdo (fecham no X, no Esc ou fora delas).

## Desktop

- A janela abre na hora, no último tema escolhido; o motor sobe como filho (o próprio Electron em modo Node) e a página carrega quando ele responde. Se o motor não sobe, a janela mostra o motivo e "Tentar de novo".
- O motor usa sempre a mesma porta, guardada em `<dados>/electron/port`: a origem da página não muda e as escolhas no `localStorage` continuam. Se a porta estiver ocupada, pega outra e guarda.
- O desktop segura o stdin do motor: fechar o app fecha o stdin e o motor desliga limpo; depois de 5 s, a árvore é morta.
- `window.desktop` (`preload.cjs`) é a única ponte; `access.cjs` diz quem pode chamar cada canal. A barra de título segue o tema da página.
- Toda sessão nasce sem permissões do navegador (câmera, microfone, abrir outro programa…): só copiar e tela cheia (`session-created` em `main.cjs`); a do próprio app, só copiar e mostrar avisos (notificações).
- Quem pode chamar cada canal da ponte está em `desktop/access.cjs` (página local, servidor pareado, máquina de outra pessoa). Canal fora da lista não registra.

## Provedor falso

Cada gravação é um JSONL: cabeçalho (CLI, versão, modelo, argumentos, cenário), eventos em ordem e a saída. `fake-cli.ts` toca a gravação: escreve o que a CLI escreveu, espera cada linha de entrada e confere o formato, e troca os ids escolhidos pelo cliente pelos que chegaram. Gravações HTTP sobem um servidor com senha que responde o que foi gravado e transmite os eventos SSE.

A limpeza (`sanitize`) tira caminhos da pasta pessoal, usuário, máquina, e-mails, tokens, dados de conta, plano e cota, servidores MCP, plugins e ajustes do dono. `leaks()` falha o teste se uma gravação ainda tiver algo que a limpeza mudaria.
