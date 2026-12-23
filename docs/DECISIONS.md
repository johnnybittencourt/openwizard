# Registro de decisões (ADRs)

> As primeiras ADRs foram escritas para o app 0.1 e citam pastas daquela época (`server/`, `client/` e `cli/`). Hoje o código fica em `engine/`, `ui/`, `shared/` e `desktop/` ([ARCHITECTURE](ARCHITECTURE.md)); as decisões continuam valendo, os caminhos antigos são histórico.

> Formato: contexto, decisão, consequências. Status: **aceita** (vale e deve ser seguida), **proposta** (em discussão) ou **substituída por ADR-NNN**.
> Uma ADR aceita só muda por outra ADR que a substitua. Para propor uma, abra uma issue ou um PR com a ADR nova ([CONTRIBUTING](../CONTRIBUTING.md)).

| ADR | Título | Status |
|---|---|---|
| 001 | Arquitetura e stack | aceita |
| 002 | Identidade em um manifesto central | aceita |
| 003 | Dados, porta e identificadores isolados por instalação | aceita |
| 004 | Licença MIT e avisos de terceiros | aceita |
| 005 | Modo direto sem chamadas extras de modelo | aceita |
| 006 | Armazenamento JSON → SQLite gradual com `node:sqlite` | aceita |
| 007 | Defaults de segurança da API local | aceita |
| 008 | Dependências mínimas, versões fixas e sem scripts de instalação | aceita |
| 009 | Contrato de provedor evolui sem reescrita | aceita |
| 010 | Time de exemplo neutro e sem importação automática de bots | aceita |
| 011 | Editor, terminal e atividade dentro do workspace | aceita |
| 012 | Controles de cadeia de suprimentos | aceita |
| 013 | Interface em pt-BR e en, com a metáfora "agente/equipe" | aceita |
| 014 | Auto-descoberta das CLIs de IA e time zero-config | aceita |
| 015 | Vários times e projetos, um projeto aberto por vez | aceita |
| 016 | Time portátil sem segredos | aceita |
| 017 | CLI como cliente fino da API local | aceita |
| 018 | Segundo Cérebro: Markdown como fonte da verdade e autoria só com evidência | aceita |
| 019 | Segundo Cérebro nos turnos: proposta por convenção de texto e aprovação obrigatória | aceita |
| 020 | Editor: Monaco sob demanda, salvamento por hash | aceita |
| 021 | Terminal: PTY pré-compilado, só em loopback, logs só em memória | aceita |
| 022 | Atividade do agente: autoria só com evidência, replay, prévia só com confirmação | aceita (item 2 substituído por ADR-042) |
| 023 | Git e GitHub pelas CLIs do sistema, escritas só com aprovação | parcialmente substituída por ADR-047/048 |
| 024 | MCP: aprovação por definição exata, escopo por ferramenta, auditoria | aceita |
| 025 | Backup em pasta com manifesto e retenção manual | aceita |
| 026 | Pacotes com `@electron/packager`, instalador próprio e sem o binário do Claude Code | aceita |
| 027 | Motor do E1: comando e fato em uma transação; entregas, efeitos e `sends` | aceita |
| 028 | `synchronous=FULL` no SQLite do motor | aceita |
| 029 | Claude por `claude -p` em stream-json, com hooks e ajustes da pessoa ligados | aceita |
| 030 | Ambiente limpo para as CLIs: sem chaves de API por padrão | aceita |
| 031 | Um reaper por motor; o desktop para o motor pelo stdin | aceita |
| 032 | opencode sem `--pure`, um servidor por pasta e nível | aceita |
| 033 | Todo efeito preso ao processo: no máximo uma vez | aceita |
| 034 | Exceção à ADR-003: `api_key_env` lê uma variável com nome escolhido pela pessoa | aceita |
| 035 | Tipos do protocolo do Codex gerados e versionados | aceita |
| 036 | Recuperação: nunca reenviar sozinho; continuar o turno cortado com anti-laço | aceita |
| 037 | Guiar no Claude reinicia o turno no E1 | substituída por ADR-044 |
| 038 | API local sem token até o E6 | substituída por ADR-039 |
| 039 | Token da API por execução, em cabeçalho; o stream de eventos lido por `fetch` | aceita |
| 040 | Apagar e limpar escondem, com Desfazer por 8 s | aceita |
| 041 | Anexos por caminho, lidos pela ferramenta do próprio agente; envio antes da conversa existir | aceita |
| 042 | Ferramentas gravadas redigidas (8 KiB), detalhes sob demanda, nunca nos eventos | aceita |
| 043 | Projeto nasce de uma pasta, sem mover nada | aceita |
| 044 | Guiar no Claude entre passos de ferramenta | aceita |
| 045 | Pontos de volta por turno numa ref Git oculta por conversa | aceita |
| 046 | Editar a partir daqui (volta conversa e arquivos) e bifurcar | aceita |
| 047 | Git do chat: hooks desligados, filtros ligados, caminhos literais, push com LFS recusado | aceita |
| 048 | Worktree por conversa, opcional e fixo depois do primeiro envio | aceita |
| 049 | Ações do projeto sem PTY, saída só de leitura | aceita |
| 050 | Modo plano respondido pelo adaptador; plano antes de tarefas longas | aceita |
| 051 | Perguntas do agente respondidas no composer | aceita |
| 052 | Avisos do turno: passo atual, sem resposta e laço só avisam | aceita |
| 053 | Reiniciar turno | aceita |
| 054 | Parte feita | aceita |
| 055 | Atualização do app só com a assinatura do dono | aceita |
| 056 | As ferramentas do próprio app não perguntam duas vezes | aceita |
| 057 | A lista inteira de ferramentas do app, menos para o OpenCode | aceita |
| 058 | Permitir neste chat, e perguntar só o que precisa | aceita |

## ADR-001. Arquitetura e stack

**Contexto.** Um workspace multiagente local-first que use as assinaturas e CLIs de IA que a pessoa já tem, com interface web, app desktop e CLI sobre o mesmo estado, sem serviço em nuvem próprio.

**Decisão.** Um processo Node (Express, TypeScript) é o núcleo: orquestrador, provedores, armazenamento, API REST + SSE em `127.0.0.1`. Client React 19 + Vite, CSS puro, sem roteador nem biblioteca de estado. Desktop Electron que sobe o servidor como processo filho. CLI própria como cliente da mesma API. Tipos e manifesto em `shared/`. Testes com `node --test`.

**Consequências.** Uma API só para as três interfaces. Nada de monorepo nem reescrita: módulos novos entram como arquivos em `server/` quando houver código e teste.

## ADR-002. Identidade em um manifesto central

**Contexto.** O nome do produto aparece em servidor, client, desktop, plugin do Vite, CLI, `package.json` e templates do GitHub. Precisa sair de um lugar só.

**Decisão.** Fonte única **`shared/brand.json`** (wrapper tipado em `shared/brand.ts`): `id`, `name`, `description`, `envPrefix`, `cli`, `appId`, `port`, `devPort`, `homepage`, `icon`, `colors`. Valores derivados (pasta de dados, cookies, chaves do `localStorage`, prefixo de log, variáveis `${envPrefix}_*`) saem do código a partir dele. Arquivos que não leem o manifesto (`package.json`, `package-lock.json`, templates do GitHub, `.gitignore`, `LICENSE`, ícone) são editados à mão e conferidos por `server/brand.test.ts`.

**Consequências.** Trocar o nome é editar o manifesto e os arquivos acima; o teste aponta o que faltar ([BRANDING](BRANDING.md)). Antes de uma versão pública, o nome passa por verificação de marca.

## ADR-003. Dados, porta e identificadores isolados por instalação

**Contexto.** Um app local convive com outros apps na mesma máquina. Porta, cookies (que não separam por porta), variáveis de ambiente e a pasta do Electron precisam ser próprios, e os dados não podem ficar na pasta do app nem servir de workspace dos agentes.

**Decisão.**
1. Pasta de dados por usuário: `${envPrefix}_HOME` ou `%LOCALAPPDATA%\<id>` (não Roaming), `~/Library/Application Support/<id>` no macOS, `$XDG_DATA_HOME/<id>` ou `~/.local/share/<id>` no Linux.
2. Só variáveis `${envPrefix}_*`; nenhuma variável de outro produto é lida.
3. Porta própria (4410, dev 5280), com erro claro se ocupada.
4. Electron com nome, `userData`, App User Model ID e trava de instância únicos; o desktop confere `X-App-Id` antes de carregar.
5. `fileAllowed` recusa arquivos de time, dados do app fora de `uploads/` e backups, comparando caminhos canônicos.
6. Dados de outros apps nunca são lidos, movidos ou apagados.

**Consequências.** Teste de caminhos obrigatório (`server/local.test.ts`). Desenvolvimento com `OPENWIZARD_HOME=./.openwizard-dev` não toca no perfil real.

## ADR-004. Licença MIT e avisos de terceiros

**Contexto.** O OpenWizard usa dependências com licenças próprias; a única de produção não permissiva é `@anthropic-ai/claude-agent-sdk`. Licenças como a MIT exigem manter o aviso de copyright em toda cópia.

**Decisão.** `LICENSE` MIT do OpenWizard. Avisos de terceiros em `legal/THIRD_PARTY_NOTICES.md` (inclusive a seção de código-fonte incorporado) e a política em `legal/README.md`, levados em toda cópia e em todo pacote. Os avisos são regerados quando o lockfile muda. Nomes de terceiros (Claude, Codex, OpenCode, Gemini) aparecem só como o que são, nunca como marca do OpenWizard. Os pacotes levam só o JS do Claude Agent SDK, nunca o binário nativo do Claude Code (ADR-026).

**Consequências.** Distribuir o OpenWizard exige levar `LICENSE` e `legal/`. `server/brand.test.ts` confere a licença e a presença dos avisos. Quem redistribui pacotes confere os termos da Anthropic para o JS do SDK.

## ADR-005. Modo direto sem chamadas extras de modelo

**Contexto.** Chamadas ocultas da plataforma (memória por IA depois de cada rodada, roteador em grupos) gastam cota e mandam histórico a um provedor sem a pessoa pedir.

**Decisão.** Memória automática (`memoryAutoUpdate`) desligada por padrão; grupo em `mentions-only` por padrão; roteador `smart` só por escolha, com o custo avisado; chamadas internas com `persistSession: false`. Retry só para `session_lost`. O contador `calls` em `/api/state` separa chamadas de agentes e da plataforma.

**Consequências.** Uma mensagem numa conversa 1:1 custa uma chamada. Quem quer memória automática liga e paga por ela; a memória manual continua.

## ADR-006. Armazenamento JSON → SQLite gradual com `node:sqlite`

**Contexto.** Cada conversa é um JSON reescrito a cada mudança e tudo fica na memória. Busca, auditoria e conhecimento precisam de índice.

**Decisão.** `node:sqlite` (sem dependência nova; Node 22 ou mais novo) entra por área: Segundo Cérebro (índice + FTS5) e auditoria primeiro; conversas e tarefas depois, atrás da interface do `Store`, que tem testes de contrato. Arquivos grandes ficam fora do SQLite. Registros só de acréscimo (eventos, uso) usam o ledger JSONL.

**Consequências.** Node 22 era a versão mínima; desde 30/10/2026 é o Node 24 (o do Electron do app), porque no 22 o executor de testes encerra com temporizadores `unref`. A migração das conversas não muda o orquestrador.

## ADR-007. Defaults de segurança da API local

**Contexto.** "Localhost" não é seguro por si: sites podem fazer requisições para o loopback (inclusive por DNS rebinding) e outros processos locais o alcançam.

**Decisão.** Bind em `127.0.0.1`; recusa subir fora do loopback sem `OPENWIZARD_TOKEN`; `hostGuard` checa `Host` e `Origin`; token aleatório por execução no desktop, entregue por cookie `HttpOnly`/`SameSite=Strict`; webhook das rotinas só com `OPENWIZARD_HOOKS=1`; aprovação `ask-dangerous` por padrão; `CSP: sandbox` em `/api/file`; `/api/open` sem shell; segredos de MCP mascarados na API.

**Consequências.** Clientes sem navegador (CLI, curl) funcionam porque não mandam `Origin`. `npm run dev` e `npm start` no navegador não têm token: outros processos do mesmo usuário alcançam a API nesses modos ([SECURITY](SECURITY.pt-BR.md)).

## ADR-008. Dependências mínimas, versões fixas e sem scripts de instalação

**Contexto.** Cada dependência é superfície de ataque e peso. O Electron é o runtime do desktop e precisa ficar numa linha com suporte.

**Decisão.** Dependência nova só com motivo concreto e revisão, em versão exata, instalada com `--ignore-scripts`; `npm ci --ignore-scripts` é o padrão. As dependências com binário (Electron, `@lydell/node-pty` com `.node` N-API pré-compilados) são as únicas exceções revisadas. Editor (`monaco-editor`), terminal (`@xterm/xterm`, `@xterm/addon-fit`, `@lydell/node-pty`) e empacotamento (`@electron/packager`) entraram assim. Correções de segurança transitivas por `overrides` quando preciso (`dompurify`). `npm audit` a cada versão.

**Consequências.** Sem framework de testes, sem biblioteca de estado, sem Ink na CLI. O binário do Electron é baixado à parte (`node node_modules/electron/install.js`).

## ADR-009. Contrato de provedor evolui sem reescrita

**Contexto.** O `ProviderRunner` com callbacks funciona para todos os adaptadores. Faltavam capacidades declaradas, classificação de erros e ids de turno.

**Decisão.** Manter `ProviderRunner`. Acrescentar `CAPABILITIES` por adaptador, `errorKind` no resultado (`auth`, `rate_limit`, `context_overflow`, `session_lost`, `cancelled`, `other`, via `classifyError`), `taskId`/`runId` nos parâmetros e `onTool`/`onFileTool` para quem relata ferramentas. Sem trocar para iteradores assíncronos nem separar sessão até haver necessidade.

**Consequências.** A interface avisa o que cada provedor não faz em vez de fingir. Provedor novo = adaptador + entrada em `RUNNERS` e `CAPABILITIES`.

## ADR-010. Time de exemplo neutro e sem importação automática de bots

**Contexto.** `team.example.json` vira o time quando não há CLI logada (ADR-014). Um exemplo grande, com modelos caros e ferramentas de escrita em `auto`, seria ruim para custo e segurança.

**Decisão.** Exemplo mínimo: dois agentes, só ferramentas de leitura, `approvals: "ask-dangerous"`, `groupMode: "mentions-only"`. Nenhuma leitura de `~/.claude`, `~/.codex` etc.; bots de fora só por importação explícita.

**Consequências.** Quem começa tem poucos agentes e custo baixo. `server/brand.test.ts` confere que o exemplo continua neutro e cauteloso.

## ADR-011. Editor, terminal e atividade dentro do workspace

**Contexto.** Para trabalhar sem abrir outro editor, o app precisa de editor manual, terminal e uma forma de ver o que os agentes fazem, sem chamadas extras de modelo e sem simular digitação.

**Decisão.** Editor Monaco (ADR-020), terminal PTY (ADR-021) e a atividade de cada turno sob a mensagem do agente (ADR-022) consomem o mesmo barramento de eventos (`runId`/`taskId`, `file.changed`). Acompanhar não chama modelo.

**Consequências.** Não há tela separada de acompanhamento: a atividade fica na conversa e a prévia web é um painel próprio.

## ADR-012. Controles de cadeia de suprimentos

**Contexto.** Repositórios abertos no editor podem trazer tarefas que rodam ao abrir a pasta (`.vscode/tasks.json` com `runOn: folderOpen`), binários disfarçados de recurso e scripts de pacote.

**Decisão.** Código de terceiros é fonte não confiável: revisar `.vscode/`, `.github/`, binários e mudanças de `.gitignore` antes de aceitar; Workspace Trust ligado e tarefas automáticas do editor desligadas; `npm ci --ignore-scripts`; lockfile versionado. `server/brand.test.ts` falha se `.vscode/tasks.json` ou `public/fonts/` aparecerem. O git do app roda com hooks desligados e filtros do repositório ligados (ADR-047).

**Consequências.** Contribuições com `.vscode/` ou binários novos pedem revisão extra ([SECURITY](SECURITY.pt-BR.md) §7).

## ADR-013. Interface em pt-BR e en, com a metáfora "agente/equipe"

**Contexto.** A interface precisa de português e inglês sem dependência nova, e a metáfora dos prompts antigos ("employee") não serve para a interface.

**Decisão.** `client/src/i18n.ts` com as duas línguas, `t(chave, vars)`, plural por `Intl.PluralRules` e datas, números e custos por `Intl`. Padrão: pt-BR, ou en quando o sistema está em inglês; escolha em Configurações → Geral. Na interface, "agente" e "equipe". Continuam em inglês: CLI, mensagens do servidor, menus do Monaco e do xterm e os prompts dos agentes; os agentes respondem no idioma em que a pessoa escreve.

**Consequências.** Todo texto novo precisa das duas línguas; `server/i18n.test.ts` confere chaves, placeholders e plurais e barra a metáfora antiga.

## ADR-014. Auto-descoberta das CLIs de IA e time zero-config

**Contexto.** A pessoa já tem CLIs instaladas e logadas em lugares variados (PATH, npm global, extensões de editor). Pedir caminhos ou chaves seria atrito.

**Decisão.**
1. `server/providers/discover.ts` procura cada CLI numa tabela `SPECS` (PATH, npm, extensões de VS Code/Cursor/Windsurf, Homebrew, pastas usuais) e fica com a versão mais nova.
2. Login só pelo comando de status da CLI; nunca se abre arquivo de credencial; do status do Claude ficam só `loggedIn` e `authMethod`.
3. Execução sem shell: shims `.cmd` do npm resolvidos para o alvo; `.cmd` desconhecido ignorado.
4. Claude roda pelo Agent SDK com `pathToClaudeCodeExecutable` = cópia mais nova encontrada; sem descoberta, o binário do SDK.
5. Primeiro boot sem time: um agente por CLI logada.

**Consequências.** Zero configuração para quem já usa as CLIs. Um binário plantado com versão alta numa pasta do usuário seria escolhido (risco aceito, a tela mostra o caminho). Gemini fica "desconhecido" por não ter comando de status.

## ADR-015. Vários times e projetos, um projeto aberto por vez

**Contexto.** A pessoa trabalha em vários projetos, cada um com pasta, time e conversas que não devem se misturar.

**Decisão.** Times em `<home>/teams/<id>.json`; projetos em `<data>/projects.json`, cada um com pasta, time e pasta de dados própria (conversas, sessões, tarefas, rotinas, memória). Um projeto aberto por vez: `activate(projeto)` monta o núcleo dele; trocar exige nenhuma rodada em andamento. Templates de time em `templates/`. O `team.json` de um time só é copiado uma vez para `teams/default.json`.

**Consequências.** Rotinas de projetos fechados não rodam. O mesmo agente em dois projetos tem sessões separadas.

## ADR-016. Time portátil sem segredos

**Contexto.** Exportar um time num computador e importar noutro sem levar logins, chaves, histórico ou caminhos locais, sem dependência nova.

**Decisão.**
1. Formato próprio `<id>-team` v1 (`.<id>-team.json`), separado do arquivo de time; o import recusa versões mais novas com mensagem clara.
2. Validador escrito à mão; campo desconhecido não é aplicado e aparece no preview.
3. Export por lista de permissão: campo novo do time não vaza por padrão.
4. Detector de segredos: padrões conhecidos bloqueiam; alta entropia só avisa. Caminhos locais viram placeholders antes da varredura.
5. Import sempre cria um time novo, com campos de segurança restritivos; regras "allow" e definições de MCP não entram.
6. Provedor e modelo são preferência: agente numa CLI não logada vai para a primeira logada.

**Consequências.** MCPs e chaves são refeitos à mão no destino, de propósito. Export e import também pela CLI (`openwizard team export|import`).

## ADR-017. CLI como cliente fino da API local

**Contexto.** A CLI precisa das mesmas conversas, times e tarefas do desktop, sem duplicar orquestração.

**Decisão.** `cli/` fala só REST + SSE com o servidor; não importa orquestrador nem armazenamento. Descobre a porta e o token por `PORT`, pelo arquivo de sessão do desktop (`<home>/desktop-session.json`, descartado se o processo dono morreu) ou pelo manifesto; `OPENWIZARD_TOKEN` nunca vai para uma porta lida do arquivo. Servidor parado: só sobe com consentimento, sempre em loopback e com token próprio. `readline` + ANSI, sem dependência.

**Consequências.** O token do desktop fica legível por processos do mesmo usuário, que já leem os times e as credenciais das CLIs (fora do modelo de ameaça). O servidor iniciado pela CLI não abre a interface web sem o token.

## ADR-018. Segundo Cérebro: Markdown como fonte da verdade e autoria só com evidência

**Contexto.** Notas precisam ser arquivos Markdown comuns, legíveis por qualquer editor de notas, com busca, links e histórico confiável, sem dependência nova.

**Decisão.** Vault Markdown por projeto (padrão `<home>/knowledge/<projeto>/` ou uma pasta escolhida), índice `node:sqlite` por vault com `notes`, `links`, `tags`, `revisions` e FTS5, migrações versionadas. Autoria `user`, `external`, `unknown` ou `agent` (só por proposta aprovada). Escrita atômica com conflito por hash; detector de segredos ao gravar pela API. Grafo é dado, desenhado em SVG próprio.

**Consequências.** O histórico só existe no índice: apagá-lo reconstrói notas e busca, mas perde revisões. Um agente que edita o vault com as próprias ferramentas aparece como `external`.

## ADR-019. Segundo Cérebro nos turnos: proposta por convenção de texto e aprovação obrigatória

**Contexto.** Agentes devem poder documentar sem chamada extra de modelo, sem instalar nada no provedor e sem gravar nada sem a pessoa aprovar.

**Decisão.** Proposta = bloco `<kb-note path="…">Markdown</kb-note>` na própria resposta, em qualquer provedor, até 3 por resposta. O orquestrador tira o bloco e cria uma proposta pendente; aprovar grava uma revisão `agent` com agente, tarefa, conversa e mensagem. Proposta com segredo é recusada; proposta de edição guarda o hash da nota no início do turno (edição da pessoa no meio faz a aprovação dar conflito). Contexto: até 3 trechos curtos do vault por mensagem, só com permissão do projeto (desligada por padrão), marcados como dados.

**Consequências.** O modelo pode ignorar a convenção; aí nada é proposto. Trechos de notas podem carregar prompt injection: o contexto é opcional e as aprovações de ferramentas continuam valendo.

## ADR-020. Editor: Monaco sob demanda, salvamento por hash

**Contexto.** Um editor real, com explorador, salvamento seguro e diff das mudanças dos agentes, só nas pastas autorizadas e sem pesar a primeira carga.

**Decisão.** Monaco carregado sob demanda (`React.lazy`), workers servidos pelo próprio app, sem CDN. Raízes: pasta do projeto, pastas dos agentes e worktrees, conferidas por `fileAllowed`. Salvar só sobrescreve arquivo cujo hash bate com o aberto (409 com o conteúdo atual caso contrário), até 1 MB. Mudanças de agentes registradas só com evidência (hook `PreToolUse` do Claude, ferramentas locais da API), com o conteúdo anterior em `editor-blobs/`; diff contra a mudança do agente ou contra o HEAD por git plumbing.

**Consequências.** Primeira carga quase igual; o editor custa cerca de 1 MB gzip ao abrir. Codex, OpenCode e Gemini não avisam antes de escrever: para eles vale o diff contra o HEAD.

## ADR-021. Terminal: PTY pré-compilado, só em loopback, logs só em memória

**Contexto.** Um terminal por projeto, que funcione no Node do sistema e no Electron sem toolchain de compilação, e que nunca fique acessível pela rede.

**Decisão.** `@lydell/node-pty` (binários N-API pré-compilados, sem script de instalação), com fallback por pipes rotulado. SSE + POST no mesmo servidor, só com servidor em loopback e cliente local, com checagem de `Origin` também no stream. Shell escolhido por id, com caminho e argumentos fixos no servidor. Saída só em memória (256 K caracteres por sessão, 8 sessões). Fechar a aba ou o servidor encerra a árvore; um vigia mata os shells se o servidor morrer de forma abrupta.

**Consequências.** Nada do terminal vai para disco, porque ele mostra segredos. No modo remoto o terminal não existe.

## ADR-022. Atividade do agente: autoria só com evidência, replay, prévia só com confirmação

**Contexto.** Mostrar o que o agente faz de verdade (ferramentas, saída, arquivos com diff, aprovações), sem chamada de modelo e sem inventar autoria.

**Decisão.**
1. **Autoria:** `agent` só quando a ferramenta foi reportada antes de escrever (ADR-020); `user` ao salvar no editor; `unknown` quando um watcher da pasta do projeto vê uma escrita que ninguém anunciou, com as tarefas que rodavam naquele momento (não é autoria).
2. **Saída de ferramentas:** o resultado que o provedor já devolve vira `tool.stdout`/`tool.stderr` no fim, cortado e redigido, só em memória.
3. **Na conversa:** os eventos de cada turno são agrupados por mensagem (`activityByMessage`, `shared/live.ts`) e mostrados sob a resposta do agente.
4. **Histórico:** o anel de eventos vai para o ledger e sobrevive a reinícios; um JSONL por projeto guarda o replay por tarefa.
5. **Prévia:** um servidor de dev por vez, só os scripts `dev`, `start` ou `preview`, só depois de confirmar; URL só a que o servidor imprimir, em loopback e noutra porta; iframe com `sandbox`.

**Consequências.** Mudanças sem evidência aparecem como `unknown` ou não aparecem na mensagem. Morte abrupta do servidor pode deixar o servidor de dev órfão. Provedores que não relatam ferramentas mostram só as linhas de atividade.

## ADR-023. Git e GitHub pelas CLIs do sistema, escritas só com aprovação

**Contexto.** Os agentes precisam de commits ligados à tarefa e de pastas separadas por conversa, sem dar a eles o poder de publicar sozinhos.

**Decisão.** `server/tools/git.ts` roda o git e o `gh` do sistema por caminho absoluto, sem shell, com hooks, fsmonitor, textconv, diff externo e filtros do repositório desligados. Commit, push, merge, remoção forçada de worktree e PR só com `confirm`. Trailers `Task:`/`Agent:` só quando o registro de mudanças bate com o disco. Worktrees em `<home>/worktrees/<projeto>/<id>` por conversa, usadas como cwd dos agentes. GitHub só pela CLI `gh` com o login do usuário; o token nunca é lido.

**Consequências.** Sem dependência nova. Hooks legítimos (lint em pre-commit) não rodam pelo painel. Worktree separa a pasta, não isola.

## ADR-024. MCP: aprovação por definição exata, escopo por ferramenta, auditoria

**Contexto.** Um servidor MCP roda código na máquina com a conta do usuário e pode mudar de definição sem ninguém perceber.

**Decisão.** Registro em `audit.sqlite`: um servidor só inicia com aprovação da definição exata (HMAC de tipo, comando, args, env, URL e headers); mudança bloqueia de novo; escopo por ferramenta aplicado pelo hook `PreToolUse` em qualquer modo. O log é alimentado pelo fluxo de eventos (`tool.*`, `approval.*`, `mcp.blocked`), redigido e cortado, com 90 dias ou 50.000 linhas. Aviso para pacote sem versão fixa e script local relativo.

**Consequências.** Banco indisponível = nenhum MCP inicia. MCP configurado direto nas outras CLIs fica fora do registro.

## ADR-025. Backup em pasta com manifesto e retenção manual

**Contexto.** Backup e restauração verificáveis, sem formato novo nem dependência, e limpeza que nunca apague o que a pessoa não viu.

**Decisão.** Backup = pasta datada com `files/` e `manifest.json` (sha256 por arquivo), SQLite por `VACUUM INTO`. Restauração só numa pasta nova, conferida antes e depois. Retenção configurável com prévia e confirmação por item; conversas, notas, times e auditoria nunca entram na limpeza. JSON com escrita atômica e quarentena de arquivo corrompido.

**Consequências.** Backup não é cifrado nem agendado e contém as chaves de API. Backup e limpeza são síncronos por enquanto.

## ADR-055. Atualização do app só com a assinatura do dono

**Contexto.** O atualizador confiava no sha512 que fica no mesmo servidor do instalador: quem escrevesse no servidor de downloads trocaria os dois e instalaria o que quisesse em todas as máquinas.

**Decisão.** Cada `latest*.yml` leva uma assinatura Ed25519 (`node:crypto`, sem dependência) sobre o sistema a que se destina e tudo o que o arquivo diz (versão, nome e sha512 de cada arquivo, notas). A chave privada fica só com o dono, fora do repositório e do CI, e a assinatura é feita na máquina dele antes do envio (`scripts/update-signing.mjs`). O app leva as chaves públicas (`desktop/update-keys.json`) e confere em três pontos, iguais no Windows, no macOS e no Linux (`desktop/update-signature.cjs`): a assinatura e a versão antes de baixar, o arquivo depois de baixar e o arquivo de novo antes de instalar (no clique e, com o motor já parado, logo antes de abrir o instalador). Sem chave no pacote, toda atualização é recusada.

**Consequências.** Perder a chave sem cópia deixa os apps instalados sem atualização automática. Um servidor invadido pode esconder uma versão nova ou oferecer uma assinada que não é a última, mas nunca uma mais velha que a instalada.

## ADR-026. Pacotes com `@electron/packager`, instalador próprio e sem o binário do Claude Code

**Contexto.** Um pacote instalável sem dados nem segredos, sem dependência pesada e sem redistribuir o binário proprietário do Claude Code.

**Decisão.**
1. `@electron/packager` em versão fixa: só JS, reaproveita o Electron do cache.
2. Sem asar: o servidor roda como filho do próprio executável e o `node-pty` carrega `.node` de pasta comum.
3. Lista do que entra (não do que sai), e o build falha se achar arquivo de time, dados, `.env`, SQLite, sessão do desktop, testes ou o binário do Claude Code (`scripts/dist-common.mjs`).
4. Vai só o JS do Claude Agent SDK; o app usa o Claude Code instalado pelo usuário (ADR-014).
5. Atualização só com origem configurada pelo usuário (pasta ou https), conferida por sha256 e instalada só depois do clique (`desktop/updater.cjs`); sem canal embutido.
6. Ícone e metadados do manifesto.
7. Windows: instalador por usuário próprio (`scripts/win-setup.cs`, compilado com o `csc.exe` do .NET Framework que vem no Windows), sem administrador, com atalho e desinstalador, e zip portátil. macOS: `.dmg` com assinatura ad-hoc.

**Consequências.** Sem assinatura: SmartScreen e Gatekeeper avisam na primeira abertura. O build Windows só roda no Windows e o do macOS só no macOS. Sem o Claude Code instalado, o provedor Claude fica indisponível no pacote.

## ADR-027. Motor do E1: comando e fato em uma transação; entregas, efeitos e `sends`

**Contexto.** O motor não pode perder nem duplicar mensagem quando o app, a CLI ou a máquina caem no meio de um turno.

**Decisão.**
1. Todo comando da interface (`{id, type, payload}`) e todo fato do provedor é **uma** transação SQLite (`BEGIN IMMEDIATE`) com projeções, eventos, recibo e efeitos. Comando repetido devolve o recibo guardado; a recusa também fica guardada.
2. **Entregas** (caixa durável) decidem *o quê* roda; **efeitos** (`startTurn`, `steer`, `interrupt`, `answer`) decidem *como* chega ao processo; a linha `sends` (chave primária entrega + sessão) é gravada logo antes da escrita: "tem `sends`" = "talvez escrito".
3. Quando o provedor encerra o turno com falha e diz que não respondeu (limite, login, recusa), a entrega volta à fila e a linha `sends` daquele turno sai: a nova tentativa na mesma sessão é um envio novo, não uma repetição.
4. Um envio recusado de forma classificada pelo adaptador (status HTTP, "turno já rodando", sessão drenada) encerra o turno como falha; qualquer outro erro de escrita vira "incerto".
5. A interface lê `/api/state`, o snapshot da conversa e o SSE, que lê a tabela `events` depois de cada commit (replay e ao vivo são o mesmo código).

**Consequências.** "Entregue duas vezes" vira erro de chave primária. Os invariantes (`engine/invariants.ts`) são conferidos depois de cada passo dos testes do motor.

## ADR-028. `synchronous=FULL` no SQLite do motor

**Contexto.** Com `NORMAL`, uma queda de energia pode desfazer o último commit: um turno já enviado some do banco e seria enviado de novo.

**Decisão.** `PRAGMA synchronous = FULL` em `openDb`.

**Consequências.** Cada commit custa de 5 a 20 ms a mais no Windows; aceito, porque o motor faz poucas transações por segundo.

## ADR-029. Claude por `claude -p` em stream-json, com hooks e ajustes da pessoa ligados

**Contexto.** O turno precisa gastar o mesmo que no terminal e respeitar o que a pessoa configurou na CLI.

**Decisão.** `claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --replay-user-messages`, com `--session-id` no primeiro turno e `--resume` depois, MCP estrito e vazio enquanto o app não passa servidores, e sem `--append-system-prompt` quando as instruções estão vazias. Níveis: "Perguntar antes" = `--permission-mode manual --permission-prompt-tool stdio`; "Editar na pasta" = `acceptEdits` com o mesmo pedido de permissão; "Acesso total" = `bypassPermissions`. A confirmação do turno é o eco da linha da pessoa com o nosso `uuid`.

**Consequências.** Medido em 29/10 com o mesmo prompt e modelo: o turno pelo motor usou 31.034 tokens de prompt; o `claude -p` simples, 32.881. A diferença vem dos servidores MCP da pessoa, que o motor não carrega. Os ajustes da pessoa podem aprovar uma ferramenta sem passar pelo nosso pedido; o nível passado continua sendo o registrado.

**Ajustes que vêm da pasta.** Valem os ajustes da pessoa; os do projeto (`.claude/`) podem ser de um estranho, e com `-p` a CLI pula a pergunta de confiança dela. O app pergunta uma vez por pasta de projeto, só quando há algo que roda ou libera ações sozinho (hook, comando auxiliar, variável, plugin, permissão pronta, skill que traz isso); sem resposta, o Claude abre com `--setting-sources user` e recebe o CLAUDE.md como texto. O que não dá para ler (arquivo grande demais, pasta com milhares de itens) também pergunta, e um `settings.local.json` que vem pelo Git conta como da pasta, não da pessoa. Um item novo pergunta de novo; o conteúdo dos scripts que um hook chama não é conferido. Regras em `engine/trust.ts`. Textos auxiliares (commit, título, ramo) e o guia de revisão nunca carregam ajustes de pasta. O prompt do sistema vai num arquivo privado (`--append-system-prompt-file`), fora da linha de comando.

## ADR-030. Ambiente limpo para as CLIs: sem chaves de API por padrão

**Contexto.** Uma `ANTHROPIC_API_KEY` ou `OPENAI_API_KEY` esquecida no ambiente faz a CLI cobrar por uso em vez de usar a assinatura.

**Decisão.** `procs.cleanEnv` tira do ambiente das CLIs as variáveis de editor, de sessão de agente pai, do npm e do próprio app, e as chaves de API dos provedores. Valores que o adaptador passa adiante (senha do servidor opencode, chave lida por `api_key_env`) entram na lista de segredos e são apagados de todo evento, falha e log.

**Consequências.** Quem quer pagar por uso escolhe um agente OpenAI-compatível com `api_key_env` (ADR-034).

## ADR-031. Um reaper por motor; o desktop para o motor pelo stdin

**Contexto.** Fechar o app não pode deixar CLI viva.

**Decisão.** Cada motor sobe um processo node pequeno (`engine/reaper.ts`) ligado por IPC; cada CLI iniciada é registrada nele e sai do registro quando termina. Se o canal cai (motor morto), o reaper mata as árvores registradas. O desktop segura o stdin do motor (`OPENWIZARD_STDIN_LIFELINE=1`): fim do stdin = desligar limpo; depois de 5 s, mata a árvore. No desligar limpo, a CLI no meio de um turno tem a árvore morta na hora (no Windows, uma saída educada deixaria os filhos dela órfãos); a ociosa sai educadamente.

**Consequências.** No Windows, o Node põe os filhos do motor num job que morre com ele, então a CLI some mesmo sem o reaper, mas o reaper também morreria junto: por isso ele sobe `detached` (fora do job). Um neto que se soltou da CLI (iniciado como `detached`) fica fora de todo job; o reaper o acha pelo pid do pai morto, que o Windows guarda, numa lista de processos lida pelo WMI via `cscript` (sem PowerShell, sem módulo nativo; `wmic` já não vem no Windows 11). Só conta quem nasceu depois do registro da CLI, e um pid reaproveitado por processo mais novo é ignorado. Sem o Windows Script Host, volta ao `taskkill /T`, que não acha o neto solto. No POSIX, o reaper mata o grupo inteiro.

## ADR-032. opencode sem `--pure`, um servidor por pasta e nível

**Contexto.** Os plugins e ganchos da pessoa no opencode devem valer, como os hooks no Claude.

**Decisão.** `opencode serve` em porta escolhida por nós, com senha nova por servidor, sem `--pure` e com as permissões do nível em `OPENCODE_CONFIG_CONTENT`. Um servidor por (pasta, nível), compartilhado pelas conversas dessa pasta e morto quando a última fecha. O servidor que a pessoa mesma roda nunca é tocado.

**Consequências.** Uma pasta com conversas em níveis diferentes pode ter dois servidores.

## ADR-033. Todo efeito preso ao processo: no máximo uma vez

**Contexto.** Um efeito repetido depois de uma queda (mandar a mensagem de novo, responder de novo um pedido) é exatamente o que o motor deve evitar.

**Decisão.** Os quatro efeitos do E1 rodam no máximo uma vez: `running` nunca volta a `pending` (gatilho no banco); na recuperação viram `retired`. Fechar processo ocioso é ação em memória. O "continuar depois de desligar" é uma entrega de continuação criada no boot.

**Consequências.** Um efeito cortado por uma queda não é refeito; o que ele faria é decidido pela recuperação (ADR-036).

## ADR-034. Exceção à ADR-003: `api_key_env` lê uma variável com nome escolhido pela pessoa

**Contexto.** A ADR-003 diz que o app só lê variáveis `OPENWIZARD_*`. Um provedor OpenAI-compatível precisa de uma chave que a pessoa já guarda no ambiente.

**Decisão.** O agente guarda o **nome** da variável (`api_key_env`), nunca o valor. O adaptador lê o valor na hora do turno, o põe no cabeçalho e na lista de segredos.

**Consequências.** O valor nunca chega ao banco, a eventos nem a logs (teste "segredos nunca aparecem").

## ADR-035. Tipos do protocolo do Codex gerados e versionados

**Contexto.** O `codex app-server` muda entre versões; o adaptador deve quebrar no build, não com a pessoa usando.

**Decisão.** `scripts/codex-types.mjs` roda `codex app-server generate-ts` e grava só os tipos usados em `engine/providers/codex-protocol.ts`, versionado. O adaptador importa só esses tipos.

**Consequências.** Regenerar exige o Codex instalado; o CI só compila o arquivo versionado.

## ADR-036. Recuperação: nunca reenviar sozinho; continuar o turno cortado com anti-laço

**Contexto.** Depois de uma queda, o motor decide o que fazer com cada turno ativo sem perder nem duplicar.

**Decisão.** Uma função (`onLost`) decide, no boot e em execução:
- não enviado: volta à fila;
- enviado sem confirmação: "incerto", com "Mandar de novo"; nunca reenvia sozinho;
- confirmado: continua na mesma sessão com a mensagem visível "Continue de onde parou." (no máximo 3 vezes por conversa em 5 minutos; ligado por padrão, com opção para desligar). Se há mensagem da pessoa na fila, ela leva uma nota de corte em vez de uma continuação;
- sem sessão para retomar: repete uma vez, nunca se o turno já agiu para fora. Turno que agiu nunca roda em outro modelo.

Um segundo motor na mesma pasta de dados é recusado (lease com batida a cada 5 s). Parar segura a fila daquela conversa até a próxima mensagem da pessoa. Arquivar com turno ativo é recusado.

**Consequências.** A faixa "O app reiniciou e cortou N respostas" conta toda resposta cortada no meio, continuada ou não. A opção fica em Configurações → Aparência → Conversas.

## ADR-037. Guiar no Claude reinicia o turno no E1

**Contexto.** Uma gravação real mostra que uma segunda linha de usuário enviada no meio de uma ferramenta entra no mesmo turno do Claude (um resultado responde às duas). Fora de uma ferramenta, a linha viraria um turno separado, e o adaptador conta um turno por resultado.

**Decisão.** No E1, guiar no Claude continua sendo interromper e mandar como próxima mensagem (`steer: 'restart'`). A gravação fica como prova num teste.

**Consequências.** Guiar durante um comando longo interrompe o comando. Guiar nativo só com uma ferramenta aberta pode vir depois, com uma gravação do caso em que a ferramenta termina antes da linha chegar.

## ADR-038. API local sem token até o E6

**Contexto.** O motor escuta só em 127.0.0.1 e confere Host, Origin e Sec-Fetch-Site. Outro processo da mesma máquina, ou outro usuário dela, ainda pode chamar `/api/*` sem esses cabeçalhos e mandar um agente com nível `full` rodar.

**Decisão.** O token por execução (cookie do desktop) fica para o E6, como bloqueio de lançamento. Até lá, o motor e o modo dev não devem rodar em máquina com mais de um usuário.

**Consequências.** Nenhum build público sai antes do token. A pasta de dados já nasce só do usuário (0700 no macOS e Linux).

## ADR-039. Token da API por execução, em cabeçalho; o stream de eventos lido por `fetch`

**Contexto.** A ADR-038 adiou o token e deixou a API aberta a qualquer processo da máquina, inclusive de outro usuário. O token precisa valer para os comandos, as leituras e o stream de eventos, no desktop e no navegador, e o `EventSource` não manda cabeçalho. Um cookie resolveria o `EventSource`, mas cookie não separa porta: um cookie de `127.0.0.1` vai junto para qualquer outro servidor local que a pessoa abrir no mesmo navegador.

**Decisão.** Um token aleatório de 256 bits por execução do motor. Toda rota `/api/*` (inclusive `/api/health` e o stream) exige `Authorization: Bearer <token>`; sem ele, ou com outro, a resposta é 401. A comparação é em tempo constante (`timingSafeEqual` sobre o SHA-256 dos dois lados, o que também iguala os tamanhos). A página estática abre sem token. Host, Origin e Sec-Fetch-Site continuam conferidos.

- **Desktop:** quem inicia o motor (`desktop/engine.cjs`) sorteia o token e o entrega no ambiente do processo filho (`OPENWIZARD_TOKEN`); o motor o tira do próprio ambiente na hora, e nenhuma CLI o herda. A página pede o token pela ponte (`window.desktop.token()`), e o desktop só responde para a página da própria origem. O token não passa pela saída do motor nem vai para log.
- **Navegador e `npm run dev`:** sem token no ambiente, o motor sorteia um e imprime uma vez `open <url>/#token=...` (no fragmento, que o navegador não manda ao servidor; nunca na query). A página guarda o token no `sessionStorage` e tira o fragmento do endereço antes de desenhar.
- **Stream de eventos:** a interface lê `/api/events` com `fetch` e um leitor de SSE próprio, com o mesmo cabeçalho. Um transporte só, sem cookie e sem token na URL.

**Consequências.** Outro processo, de outro usuário, não usa a API sem ler a memória ou o ambiente do motor, o que o sistema já impede. Um processo do mesmo usuário continua fora do que dá para proteger (ele já lê a pasta de dados). A cada reinício do motor no modo dev (`tsx watch`), o token muda e a aba precisa da URL nova; um 401 no stream encerra a reconexão. Deixa de valer a restrição a máquinas com um só usuário.

## ADR-040. Apagar e limpar escondem, com Desfazer por 8 s

**Contexto.** Nada some sem volta: apagar uma mensagem ou limpar a conversa precisa de um Desfazer, e o Desfazer precisa devolver a conversa exatamente como estava (mesma ordem, mesma sessão do agente).

**Decisão.** `message.delete` e `conversation.clear` marcam as mensagens com um lote (`messages.deleted_batch`); `message.restore {batchId}` desmarca. Toda leitura filtra o que está marcado: snapshot, lateral (prévia, não lidas, última mensagem), busca, resumo dos turnos e o contexto que vai para outro provedor. Limpar não chama modelo: grava `cleared_at`, e só o próximo envio aposenta as sessões abertas (motivo `cleared`); desfazer antes disso mantém a sessão. Os eventos (`message.deleted`, `message.restored`) nunca levam o texto das mensagens; o cliente busca o snapshot de novo. Recusa `busy` enquanto a mensagem está na fila, rodando ou sendo escrita. A interface mostra o Desfazer por 8 s.

**Consequências.** As linhas ficam no banco (uma Lixeira pode vir depois). Uma mensagem apagada que a sessão atual já leu continua conhecida por ela. Limpar 5.000 mensagens é um UPDATE e um evento de menos de 1 KiB.

## ADR-041. Anexos por caminho, lidos pela ferramenta do próprio agente; envio antes da conversa existir

**Contexto.** Cada CLI lê arquivos com as próprias ferramentas e regras de permissão. Colar o conteúdo no texto gasta contexto e quebra com binários.

**Decisão.** O upload (`POST /api/attachments`, corpo binário com `Content-Length` obrigatório, até 100 MiB) grava em `<dados>/attachments/<conversa>/<id>/<nome seguro>` com SHA-256 e contagem de bytes; um envio cortado apaga o parcial. A mensagem guarda exatamente o que a pessoa digitou; o agente recebe, no fim do texto, um bloco "Anexos (abra se precisar):" com nome, tamanho e caminho absoluto, no idioma do app, também na passagem de contexto. Todo adaptador recebe a pasta (`OpenOpts.attachDir`). Um rascunho pode enviar arquivos antes de a conversa existir (`&draft=1`, id simples ainda livre); criar a conversa com esse id adota os arquivos. O download sai sempre como anexo (`Content-Security-Policy: sandbox`, `nosniff`). Arquivos nunca enviados somem no boot depois de 7 dias. **Sem limite de quantidade** por mensagem (decisão do dono, 03/11/2026; substitui o limite de 10 arquivos e o de 4 imagens): ficam só 100 MiB por arquivo e 250 MiB por mensagem, e um arquivo grande demais fica de fora com o nome no aviso, sem barrar os outros. Se o provedor recusar por imagens ou arquivos demais, a falha `too_many_files` diz isso em palavras simples, sem Tentar de novo e sem passar a outro provedor.

**Consequências.** O agente só abre o que precisar, e a permissão de leitura segue a da CLI. Apagar o arquivo do disco deixa a linha marcada como "não existe mais".

## ADR-042. Ferramentas gravadas redigidas (8 KiB), detalhes sob demanda, nunca nos eventos

**Contexto.** A linha do tempo mostra cada ferramenta (o que fez, em quê, se falhou) e a saída sob demanda, também depois de reiniciar. A ADR-022 guardava a saída só em memória. Entrada e saída podem ser grandes e conter segredos, e o stream de eventos tem limite de 1 MiB por cliente.

**Decisão.** Uma tabela `tool_calls` por turno: verbo, alvo (relativo à pasta da conversa), estado (`running`, `ok`, `failed`, `denied`, `cut`), posição no texto do agente (`text_at`), linhas somadas e tiradas, entrada (JSON) e o fim da saída, cada uma redigida e cortada em 8 KiB. O evento `tool.changed` é montado campo a campo e leva só a visão (sem entrada nem saída); o detalhe sai por `GET /api/turns/:id/tools/:toolId`. O snapshot manda as linhas só de turnos ativos ou que falharam; os outros chegam resumidos (contagens, arquivos mudados) e abrem com `GET /api/turns/:id`. Substitui o item 2 da ADR-022.

**Consequências.** A regra 11 (segredos nunca aparecem) cobre entrada e saída. Uma saída maior que 8 KiB mostra só o fim.

## ADR-043. Projeto nasce de uma pasta, sem mover nada

**Contexto.** "Virar projeto" não pode mexer nos arquivos da pessoa nem mudar onde o agente trabalha no meio da conversa.

**Decisão.** `project.create` usa a pasta da conversa como está: grava o projeto com a pasta normalizada (`path.resolve`, minúsculas no Windows) e liga a conversa. Só lê o disco para conferir que a pasta existe. Uma pasta que já é projeto só liga. Conversas novas no projeto trabalham na pasta dele.

**Consequências.** Dois caminhos para a mesma pasta (maiúsculas no Windows; ao abrir uma pasta, também atalhos, nomes curtos e letras de unidade) caem no mesmo projeto. Só o dono abre uma pasta que já existe (`folder` no lugar da conversa); um agente ou convidado não, e um disco inteiro ou a pasta pessoal é recusado, porque o índice de arquivos percorre a pasta toda.

## ADR-044. Guiar no Claude entre passos de ferramenta

**Contexto.** A ADR-037 fez todo "Guiar agora" no Claude interromper e recomeçar. A gravação `claude-steer-tool` mostra que uma linha de usuário escrita no stdin enquanto uma ferramenta roda entra no mesmo turno: a CLI a anuncia por `command_lifecycle` (`queued` durante a ferramenta, `started` depois do resultado dela, `completed` antes do único `result`). Três gravações novas mostram os outros caminhos: `claude-steer-late` (linha escrita fora de ferramenta: roda depois do `result`, como um segundo resultado), `claude-steer-then-stop` (linha na fila e parar antes do `started`: ela começa depois do `result` e leva outro interrupt na hora, `cancelled`) e `claude-steer-during-approval` (linha escrita com o pedido de aprovação aberto: roda depois de permitir).

**Decisão.** `caps.steer = 'tool'` no Claude. O roteamento (`route()` em `store.ts`) decide por mensagem:
1. Enfileira quando a pessoa pediu fila, ou quando o turno ativo não existe, não está `running`, não foi confirmado ou é de compactação.
2. Reinicia (interrompe e manda na frente da fila) quando a mensagem tem anexos ou nota, ou quando o modo plano dela é diferente do do turno.
3. Guia nativo quando o provedor é `native` (Codex, `turn/steer`), ou é `tool` com uma ferramenta aberta (`turns.open_tools`) e nenhuma aprovação ou pergunta pendente no turno.
4. Senão, reinicia.

O adaptador escreve `{type:'user', uuid}` com um uuid novo ligado às entregas e segue o ciclo da linha: `refused`, `discarded` ou `cancelled` sem eco no histórico viram `steerRefused` (a entrega volta para a frente da fila, presa como `steer_failed`, ou `stopped` se a pessoa pediu para parar). Uma linha ainda não começada quando chega um `result` mantém o turno aberto até o próximo `result`, com o uso somado. Depois de parar, uma linha que começa é interrompida na hora. OpenCode, ACP e OpenAI-compatível continuam com `restart`.

"Guiar agora" com o turno ainda começando ou parando fica primeiro na fila e é roteado quando o turno é confirmado (nativo se der, senão reinício). Uma escrita de guiar que falha sem resposta do provedor (rede, processo caiu, prazo) vira incerta, nunca é mandada de novo; só uma recusa do provedor a devolve à fila. Um reinício que precisa matar uma CLI que ignorou o interrupt termina `steered`, não vira turno cortado para continuar. Como cada mensagem guiou (nativo ou reinício) sai do motor, na mensagem e no `delivery.changed`, pela mesma regra; a interface não deduz.

**Consequências.** Guiar durante um comando longo não mata o comando. Guiar com texto correndo sem ferramenta, com anexos ou com aprovação aberta continua reiniciando (a resposta recomeça com a mensagem); a interface diz antes de enviar qual dos dois vai acontecer. Nenhuma linha se perde nem chega duas vezes (regra 2), coberto pelas quatro gravações. Substitui a ADR-037.

## ADR-045. Pontos de volta por turno numa ref Git oculta por conversa

**Contexto.** "Editar a partir daqui" e a aba Mudanças precisam saber o que cada turno mudou nos arquivos, exatamente, sem mexer no índice, nos ramos ou no stash da pessoa, também em pastas sem Git e com os finais de linha e filtros do repositório.

**Decisão.** `engine/checkpoint.ts` tira uma foto da pasta antes de cada turno (menos os de compactação) e no fim dele, mais fotos agrupadas depois de ferramentas que mexem para fora (só para mostrar o diff da chamada; ferramentas de subagente entram). Cada foto copia o índice real para um índice temporário, roda `add -A` nele (atributos e filtros ligados), `write-tree` e `commit-tree` com identidade própria no ambiente, e move `refs/openwizard/cp/<conversa>`: **uma ref por conversa**, na ponta da cadeia. Os bytes exatos de um arquivo que difere da forma limpa do Git ficam registrados (`cp_raw`), para a volta escrever o que estava no disco. Pastas sem Git usam um repositório nu privado em `<dados>/checkpoints/<sha1 da pasta>.git`, pelo mesmo código; a pasta pessoal, raízes de disco e pastas que contêm os dados do app são recusadas, e um repositório cuja raiz é a pasta pessoal conta como "sem Git". Limites visíveis: 5.000 caminhos, arquivos acima de 25 MiB ficam fora (listados), 100 MiB por foto, 5 s de espera antes do turno contados depois de pegar a trava (a pasta é pulada nesta execução do app depois de 2 fotos lentas seguidas), 10 s nas outras. Arquivos não rastreados com cara de segredo (`.env*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `id_rsa*`, `id_ed25519*`, `.npmrc`, `.git-credentials`, `.netrc`, `.pypirc`, `kubeconfig`, `*credentials*.json`, `*service-account*.json`, `secrets.json/yaml/toml`, `*.tfstate*`, `.docker/config.json`, `.ssh/`, `.aws/`, `.kube/`, `.gnupg/`) nunca entram. A prévia de arquivo recusa esses nomes, qualquer caminho com `.git` e conversas na pasta pessoal ou numa raiz de disco. Uma foto nunca faz um turno falhar: o problema vira `skipped` com o motivo.

**Consequências.** Índice, `HEAD`, ramos, stash, config e refs fora de `refs/openwizard/*` da pessoa não mudam (os testes comparam antes e depois). As refs aparecem em `git log --all` e em algumas interfaces gráficas; `push --mirror` as enviaria, push e clone normais não. O `.git` e a pasta de dados crescem até a limpeza com a Lixeira (E5): cada foto guarda os arquivos mudados na ref oculta da conversa, `git gc` não os recupera enquanto a ref existir, e um arquivo que muda a cada turno soma o tamanho inteiro a cada vez (bytes crus iguais à forma limpa são o mesmo objeto). Edições da própria pessoa durante um turno contam no diff dele.

## ADR-046. Editar a partir daqui (volta conversa e arquivos) e bifurcar

**Contexto.** Voltar a conversa sem voltar os arquivos deixa o agente trabalhando sobre um disco que não bate com a conversa. Voltar arquivos é a operação mais perigosa do app: não pode perder trabalho da pessoa nem de outra conversa.

**Decisão.** `conversation.rewind {files}` só na mensagem que começou um turno, com a conversa parada e a fila vazia. Sem arquivos: esconde as mensagens dali em diante e grava `cleared_at` numa transação (o próximo envio começa sessão nova, com passagem de contexto orçada). Com arquivos, `engine/rewind.ts` roda em fases: todas as conferências antes de qualquer escrita (sem ponto de volta, arquivo grande, gitlink, link simbólico, troca só de maiúsculas, pasta no lugar do arquivo, caminho que sai da pasta, mudança entre turnos, mudança depois do último turno, outra conversa que mexeu no mesmo arquivo, arquivo que o Git ignorava antes do turno, agente trabalhando na pasta); uma foto de segurança; escrita só dos caminhos que os turnos desfeitos tocaram, com os bytes exatos, por arquivo temporário e `rename`; conferência byte a byte; desfaz a partir da foto de segurança se algo falhar. Apagar só remove arquivo ou link, nunca de forma recursiva. "Desfazer" vale até o próximo envio, recusa com agente trabalhando na conversa ou na pasta e com outra volta aberta, e confere que os arquivos ainda são os que a volta escreveu. `turn.rewind` continua recusado (regras 15 e 17). `conversation.fork` copia as mensagens visíveis até a escolhida para uma conversa nova (respostas com `turn_id = fork:<nova>:<antiga>`, arquivos dos anexos copiados), na mesma pasta e com o mesmo agente; o primeiro envio leva a passagem de contexto.

**Consequências.** Uma recusa não muda hash nem data de nenhum arquivo e não esconde nada. Arquivos ignorados, grandes ou com cara de segredo nunca são tocados, e o diálogo os lista. Uma queda em `checking` não tocou nada; em `restoring`, a volta continua no boot. Ferramentas para o agente ler o histórico ficam para o E4.

## ADR-047. Git do chat: hooks desligados, filtros ligados, caminhos literais, push com LFS recusado

**Contexto.** A ADR-023 desligava hooks e filtros em todo git do app. Com filtros desligados, uma foto e uma volta de arquivo com `core.autocrlf` ou LFS gravariam bytes diferentes dos que o Git da pessoa grava. Hooks ligados rodariam código do repositório a cada foto.

**Decisão.** Todo git do motor passa por `engine/gitexec.ts`: sem shell, pelo reaper, com prazo e limite de saída, `-c core.hooksPath=<dados>/empty-hooks -c core.fsmonitor=false -c gc.auto=0 -c core.longpaths=true -c core.quotepath=off`, `--no-optional-locks`, ambiente sem `GIT_*` herdado (menos SSH, askpass e as variáveis de config global e de sistema), `GIT_TERMINAL_PROMPT=0` e `GIT_LITERAL_PATHSPECS=1` (só a foto usa `:(exclude,literal)`). **Filtros e atributos ligados.** Nunca `checkout`, `reset`, `stash`, `clean` ou escrita de config no repositório da pessoa; "dubious ownership" vira `untrusted`, nunca `safe.directory`. Commit, push e PR só no clique da pessoa, por rota HTTP, com trava por pasta (a mesma da volta), e recusados enquanto um agente trabalha numa pasta que se sobrepõe. GitHub só pelo `gh` da pessoa (`gh auth status` lido só pelo código de saída; o token nunca é lido). O botão de próxima ação sai de uma tabela pura (`shared/chat/gitaction.ts`), e cada estado desligado tem um motivo. Push vai exatamente para o remoto e o ramo do upstream (`push -- <remoto> HEAD:<ref>`), senão `-u origin HEAD:refs/heads/<ramo>`; nunca um `git push` sem destino (que seguiria `push.default`). Pede confirmação quando o destino é o ramo padrão do remoto. Repositório com LFS (`ls-files ':(attr:filter=lfs)'` acha algo, ou existe `<commonDir>/lfs`): push recusado com motivo, porque hooks desligados pulariam o pre-push do LFS. Commit só dos caminhos escolhidos, por `commit --only` num índice temporário (o que a pessoa já tinha no índice fica); sem identidade, a recusa `no_identity` não traz comando, a interface mostra o comando do i18n. Mensagem de commit sem modelo, editável ("Atualiza a.txt, b.ts e mais 2"; "Cria" quando todos são novos, "Apaga" quando todos foram apagados).

**Consequências.** Hooks legítimos (lint no pre-commit) não rodam pelo app. Substitui, da ADR-023, os filtros desligados e o "só com `confirm`" (agora é o clique da pessoa) e corrige a frase da ADR-012.

## ADR-048. Worktree por conversa, opcional e fixo depois do primeiro envio

**Contexto.** A ADR-023 criava uma worktree para toda conversa. O padrão agora é o simples: a conversa roda na pasta do projeto, e numa pasta separada só quando a pessoa pede.

**Decisão.** "Novo worktree" é uma opção do composer de rascunho, só em projetos Git ("Onde roda"), e fica fixa depois do primeiro envio. `POST /api/worktrees` roda dentro do envio pendente, é idempotente pelo caminho e cria `<worktrees>/<projeto>-<id8>/<conversa>` (o id inteiro: duas conversas nunca dividem pasta) (`worktrees` fica ao lado da pasta de conversas) com o ramo `<prefixo><slug do texto>` a partir do `HEAD` do projeto (recusa `HEAD` sem commit). Uma worktree cortada no meio (`locked initializing`) ou com a pasta sumida é removida e o ramo dela é posto de novo numa pasta nova no "Tentar de novo". Prefixo ajustável em Avançado (padrão `openwizard/`). Não instala dependências sozinho: o cartão da worktree oferece **Instalar**. Limpeza automática desligada.

**Consequências.** Mudanças não commitadas e arquivos ignorados (como `.env`) da pasta do projeto não vão para a worktree, e o cartão avisa. A worktree separa a pasta, não isola o agente do disco. Substitui, da ADR-023, a worktree para toda conversa.

## ADR-049. Ações do projeto sem PTY, saída só de leitura

**Contexto.** Rodar `npm run dev` ou os testes do projeto pelo chat é útil; um terminal interativo (PTY nativo) traz dependência compilada e superfície de ataque de que o E3 não precisa.

**Decisão.** `engine/actions.ts` lista os scripts do `package.json` e `install`, roda com o gerenciador do lockfile (pnpm, yarn, bun, senão npm; CLI ausente = desligado com motivo), sem shell nosso, pelo reaper, até 4 por conversa, com a saída num anel de 64 KiB em memória, redigido na leitura. A aba Terminal é só de leitura, com **Parar**. O `GET` é a verdade depois de reconectar; o evento `action.changed` só avisa início e fim.

**Consequências.** Sem entrada interativa nem cores. Terminal interativo fica para o E5. Fechar o app mata as ações (regra 12).

## ADR-050. Modo plano respondido pelo adaptador; plano antes de tarefas longas

**Contexto.** O modo plano do Claude termina com a ferramenta `ExitPlanMode`, que pediria aprovação. A gravação `claude-plan` mostra que, com `--permission-mode plan` e as flags do pedido de aprovação, o pedido chega por `can_use_tool`, uma recusa com nota fixa encerra o turno e nenhum arquivo é criado.

**Decisão.** `message.send {plan}` grava o modo na entrega e no turno (copiado ao reenviar, restaurar e continuar); o lote nunca mistura entregas com e sem plano. O Claude abre de novo com `--permission-mode plan` mais as flags do pedido de aprovação, em qualquer nível. O adaptador responde `ExitPlanMode` sozinho: põe o plano no texto se ainda não estiver lá e recusa com "The plan is shown to the person in the app. Stop here and wait."; nunca vira atenção. OpenCode usa o agente `plan`; o Codex não tem plano por enquanto. A resposta de um turno de plano é o cartão do plano: Implementar, Refinar, Cancelar. O ajuste "Mostrar o plano antes de tarefas longas" nasce desligado; ligado, conversas novas começam no modo plano e Implementar se aperta sozinho depois de 10 s, a não ser que a pessoa mexa no cartão ou no composer (a contagem é só do cliente e só corre com a conversa visível).

**Consequências.** Turno de plano e de implementação ficam separados, cada um com o nível gravado (regra 9). Um turno de plano custa mais que um turno comum (a gravação custou US$ 0,074, contra cerca de US$ 0,002 de um turno simples), por isso o ajuste nasce desligado.

## ADR-051. Perguntas do agente respondidas no composer

**Contexto.** Agentes fazem perguntas de escolha (Claude `AskUserQuestion`, OpenCode `question`, Codex `requestUserInput`). Um cartão na linha do tempo afasta a resposta do lugar onde a pessoa digita.

**Decisão.** Uma pergunta é uma atenção `kind='question'`, com `detail.questions` normalizado (`QuestionView[]`) e as respostas em `attention.answers`. O painel de perguntas fica no topo do composer: teclas 1–9 com o campo vazio e sem composição de IME, ou texto livre com anexos (ligados por `attachments.attention_id`); com mais de uma pergunta, um passo "Revise suas respostas". `attention.answer` confere as respostas contra as perguntas (`bad_answer`); Pular = recusa; expira em 10 min como recusa (regra 4). Claude: `allow` com `updatedInput.answers` (gravação `claude-ask-question`); no nível full a CLI nem oferece a ferramenta (`claude-question-full`), e a pergunta chega como texto. OpenCode: `POST /question/:id/reply` (gravação `opencode-serve-question`). Codex: resposta `{[id]: {answers}}`, conferida contra os tipos gerados.

**Consequências.** Perguntas não contam como "agiu" (`acted_outward` fica 0). Com o painel recolhido no chip, o texto do composer ainda responde à pergunta e nunca guia; Enter numa pergunta de várias partes reabre o painel na que falta. No Codex 0.166, o modo padrão não tem `request_user_input`: o modelo pergunta em texto e a resposta vai pelo composer (gravação `codex-question`, conferido ao vivo); por isso `caps.questions` do Codex é falso e o tratamento do cartão fica para quando ele voltar.

## ADR-052. Avisos do turno: passo atual, sem resposta e laço só avisam

**Contexto.** Um turno longo mostrava só "Trabalhando". A pessoa não via o passo em curso, não sabia se o provedor tinha calado e não percebia um agente repetindo a mesma chamada. Parar sozinho por silêncio ou por repetição cortaria trabalho legítimo: a CLI é dona do próprio laço.

**Decisão.** A linha de atividade é a pílula do turno rodando (sempre presente, no pé do turno); a faixa de atividade não muda. **Passo atual:** a pílula diz o passo das linhas de ferramenta abertas ("Rodando echo", "Lendo README.md"). **Sem resposta:** o motor marca `turn.quiet` aos 90 s sem quadro do provedor (`MS.quiet`), contados do mesmo último quadro do vigia do E1; não marca com aprovação ou pergunta esperando; marca também com ferramenta aberta (um comando longo e calado é o caso mais comum, e o interrupt do E1 segue esperando o silêncio maior da ferramenta), e um quadro novo desmarca (`since: null`). A pílula ganha `data-quiet` e "Sem resposta do Claude há 1 min"; nada é parado, e o interrupt do E1 aos 5 min continua igual. **Laço:** a mesma ferramenta com a mesma entrada 3 vezes seguidas, ou um ciclo de 2 ou 3 chamadas repetido 3 vezes (`shared/chat/activity.ts`: `SAME = 3`, `PERIODS = [2, 3]`, `REPEATS = 3`). Um aviso por turno, com **Parar** e **Guiar**; dispensado, não volta naquele turno; nunca para sozinho. A assinatura de cada chamada (`ToolView.sig`, 12 hex) é um hash da entrada redigida, nunca a entrada; num comando, a `description` (que o Claude e o OpenCode reescrevem a cada repetição) não conta. Enquanto a entrada de uma ferramenta ainda chega, a pílula mantém o passo anterior ou "Trabalhando", nunca um "Rodando" sem alvo.

**Consequências.** Nenhum aviso encerra turno nem manda nada ao provedor. Uma CLI que repete de propósito (esperar um build, por exemplo) só ganha um aviso. A entrada da ferramenta não sai do motor por causa do laço.

## ADR-053. Reiniciar turno

**Contexto.** Guiar nativo encaixa a mensagem entre passos, mas às vezes a pessoa quer que o agente largue o que está fazendo e comece de novo pela mensagem nova.

**Decisão.** O menu ao lado de Enviar tem Guiar, Enfileirar e **Reiniciar turno**. Reiniciar age sobre a mensagem digitada (`message.send {restart: true}`, que implica `mode: 'steer'`): a mensagem vai primeiro e o turno para na hora, sempre por reinício (nunca nativo), e a fila continua (não fica parada). Num turno compactando, espera a compactação acabar. Não existe "rodar de novo a última mensagem" num turno já terminado: as linhas de falha já têm Tentar de novo. Os códigos de recusa não mudam.

**Consequências.** Uma mensagem, um envio: o texto chega uma vez à CLI. O turno anterior mostra "Reiniciado" e a bolha nova diz que reiniciou para seguir a mensagem. As linhas da fila ficam onde estavam.

## ADR-054. Parte feita

**Contexto.** Um turno parado ou que falhou depois de fazer trabalho de verdade parecia igual a um que não fez nada, e a pessoa não sabia que havia mudanças para conferir.

**Decisão.** Um turno é **Parte feita** quando teve pelo menos um passo de trabalho que terminou ok **e** (terminou interrompido, mas não por guiar; **ou** falhou; **ou** terminou completo depois de você recusar um passo). A dobra ganha `data-partial` e o selo "Parte feita" na cor de aviso. Um turno completo só com passos que falharam continua normal: o agente viu a falha e respondeu, e nada ficou pela metade por causa da pessoa ou de uma queda.

**Consequências.** Parar no pedido de aprovação, sem nenhum passo ok, não é Parte feita. Guiar por reinício não marca o turno anterior (ele segue na mensagem nova). A regra é pura e vive em `shared/chat/rows.ts`, igual para todo provedor.

## ADR-056. As ferramentas do próprio app não perguntam duas vezes

**Contexto.** Fora do acesso total, a CLI pergunta antes de cada ferramenta MCP, até para procurar uma nota, e o app pergunta de novo onde importa (site novo, pagamento, terminal). Comprar um café pelo navegador pedia umas vinte aprovações.

**Decisão.** O motor responde sozinho à pergunta da CLI sobre as ferramentas de `OPEN_TOOLS` (`shared/agentTools.ts`): as que só leem, as que mexem nas notas e cartões do app e as que o próprio app já protege. O que põe outra IA para trabalhar, agenda, apaga memória ou abre o e-mail da pessoa continua perguntando, menos passar trabalho a quem a pessoa pôs abaixo daquela IA na equipe (fora do modo plano): o desenho da equipe já é a permissão. Ferramenta nova pergunta até entrar na lista; um teste obriga a decidir.

**Consequências.** A proteção dessas ferramentas é só a do app, igual para toda IA. Uma CLI que nomeia as ferramentas de um jeito que não conhecemos continua perguntando.

## ADR-057. A lista inteira de ferramentas do app, menos para o OpenCode

**Contexto.** Para gastar menos tokens, o app listava só o básico e o resto vinha por `tool_search`, que avisa a CLI para listar de novo. O Codex ignora esse aviso: procurava o quadro, o diário e as notas e nunca conseguia usar. Medido com as CLIs reais, a economia também não existia: Claude Code, Codex e Antigravity já deixam as descrições fora do prompt por conta própria, e a busca só somava passos (no Claude, 8,5 s em vez de 4,3 s para criar um cartão e anotar no diário).

**Decisão.** Toda CLI recebe a lista inteira. Só o OpenCode, que manda cada descrição ao modelo e obedece ao aviso, continua com o básico e `tool_search`. As ferramentas que a sessão mais usa (`eager`) vão marcadas para o Claude Code já carregar. As que só leem, e a delegação para a equipe, levam `readOnlyHint`: sem ele, Claude e Codex rodam as chamadas de um mesmo passo em fila, e o segundo bot só começava quando o primeiro terminava.

**Consequências.** Uma CLI desconhecida que mande tudo ao modelo gasta cerca de 6 mil tokens a mais por sessão (em cache depois da primeira chamada), mas usa todas as ferramentas. Clique e leitura de página não levam a marca: precisam manter a ordem.

## ADR-058. Permitir neste chat, e perguntar só o que precisa

**Contexto.** Em "Pedir aprovação", onde toda pessoa nova começa, o cartão só permitia uma vez: cada `npm test` e cada arquivo perguntavam para sempre. Algumas IAs perguntavam até para ler um arquivo, embora o menu de acesso diga que ler é automático. Um pedido sem resposta em 10 minutos virava recusa, e o trabalho parava pela metade com a pessoa longe da tela.

**Decisão.** O cartão ganha **Permitir neste chat** (tecla C). O alcance é o comando exato, na pasta em que ele roda. Só testes, checagens, builds, `git add` e `git commit` valem também com mais palavras no fim (`npm test …`), quando a própria CLI propõe esse começo (Claude Code e OpenCode): o que vem depois de outros começos pode ser outra ação (`git branch -D`). Mudar arquivos vale para a pasta do chat, menos o que começa com ponto (`.git`, `.claude`, `.env`), que guarda permissões, chaves e comandos que rodam sozinhos; ler uma página, para aquele site. Quem lembra é o motor (`attention.granted`, regras em `shared/chat/grants.ts`), não a CLI: ela fecha parada e esqueceria, desfazer vale na hora e cada pedido novo passa de novo pela análise de risco. O botão nunca aparece em ação arriscada, comando que fala com outro computador, apagar, ferramenta do app ou de conector, plano, nem para convidado de projeto compartilhado. Acaba no "x" do menu de acesso ou quando o chat muda de nível, e não responde nada depois de Parar. A chave que uma IA recebe para usar o app não responde pedidos nem muda nível de acesso. Comando que só lê a pasta (`onlyReads`, lista curta e fechada) é respondido sem perguntar. Um pedido espera 24 h; dentro de uma ferramenta do app, 60 min, porque a CLI desiste dela aos 65.

**Consequências.** Comando fora das listas continua perguntando. O OpenCode, que rodava rotina e delegação sem ninguém ver, agora pergunta antes das ferramentas de todo servidor que passamos a ele. Depois de reabrir o app, o que foi permitido no chat continua valendo e aparece no menu de acesso.
