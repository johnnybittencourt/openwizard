# Testes

Como rodar os testes do OpenWizard e o que cada suíte cobre.

## Rodar

```bash
npm ci --ignore-scripts   # instala sem rodar scripts de pacote
npm run typecheck         # tsc do motor e da interface, sem emitir
npm test                  # compila para dist/ e roda node --test em dist/**/*.test.js
npm run build             # motor + interface (dist/ui)
npm run test:ui           # build + os três passeios da interface no Electron (E0/E1, E2 e E3)
```

Um arquivo só: `npx tsc -p tsconfig.json && node --test dist/engine/rules.test.js`. Um teste só: acrescente `--test-name-pattern="rule 5"`.

Um teste novo é um `*.test.ts` ao lado do código (`engine/`) ou em `tests/`: o `npm test` já o pega. O runner é o `node --test` nativo, sem framework.

O CI (`.github/workflows/ci.yml`) roda typecheck, testes e build em Ubuntu, Windows e macOS com Node 24 (a versão mínima, a mesma do Electron do app), e os passeios da interface no Windows e no macOS, os sistemas do app, sobre o `dist/` já compilado. As capturas sobem como artefato `ui-<sistema>`.

## Testes do motor com CLIs falsas

Nenhum teste gasta tokens. O provedor falso toca **gravações reais** de cada CLI (`engine/providers/recordings/`), feitas uma vez com o login da pessoa, o modelo mais barato e prompts mínimos, limpas de dados pessoais e conferidas contra vazamento.

`engine/testkit.ts`:
- `openTestEngine({ recordings, clock, settings, adapters })`: motor real numa pasta temporária, relógio fixo, cada spawn de uma CLI pega a próxima gravação da fila do provedor. `te.cmd`, `te.tick`, `te.advance(ms)`, `te.idle()` e `te.crash()` conferem os invariantes (`engine/invariants.ts`) depois de cada passo.
- `te.inlog()`: o **oráculo** do lado do provedor. A CLI falsa anota o argv de cada spawn, cada linha que recebeu no stdin e cada pedido HTTP.
- `te.failAt(nome)` + `te.crash()`: queda num ponto exato (`cmd.after_commit`, `pump.after_commit`, `effect.claimed`, `turn.after_markSent`, `turn.after_write`, `turn.after_ack`, `steer.after_markSent`, `delta.before_flush`, `turn.end.before_commit`, `attention.after_answer`, `recover.mid`; E3: `cp.after_backup`, `rewind.mid_restore`, `rewind.before_done`), depois reabre na mesma pasta. `te.restart()` desliga limpo e reabre.
- Botões da CLI falsa por spawn (`{ recording, env }`): `STALL_AT=n` (fica calada e viva depois de n linhas), `EXIT_AT=n` (sai com 137), `CLOSE_AT=n`, `DUP_AT=n`, `SPAWN_CHILD=1` (cria um neto).
- `engineProcess()`: o `dist/engine/main.js` de verdade, com CLIs falsas no PATH, para quedas fora do processo (`hardKill` mata só o motor, nunca a árvore).

## O que cada suíte cobre

| Arquivo | Cobre |
|---|---|
| `engine/rules.test.ts` | As 17 regras do motor, uma por teste, de ponta a ponta com os adaptadores reais e CLIs falsas (lista abaixo) |
| `engine/acceptance.test.ts` | Critérios de aceite do E1: queda no meio de cada efeito, troca de provedor só com o delta, pedido nunca cortado, motor morto no meio do turno e reaberto, desligar limpo, uma chamada por mensagem, uso de turno interrompido, vigias e sono, limites |
| `engine/store.test.ts`, `engine/api.test.ts` | Comandos, recibos, fatos, restrições do banco; HTTP, guarda de origem, SSE com replay e reset |
| `engine/scheduler.test.ts`, `handoff.test.ts`, `failure.test.ts`, `usage.test.ts` | Ordem e esperas da fila; orçamento da passagem de contexto; classificação de falhas e descansos; uso e preço |
| `engine/runtime.test.ts`, `engine/recovery.test.ts` | Worker, agregação, vigias, prazos, fechar ocioso; `onLost`, `recover()`, lease |
| `engine/procs.test.ts`, `engine/reaper.test.ts` | Ambiente limpo, shims `.cmd`, matar árvore, porta livre; reaper |
| `engine/providers/*.test.ts` | Cada adaptador contra suas gravações (sequência de eventos esperada), JSON-RPC, gravações e limpeza |
| `engine/providers/e2-tools.test.ts` | E2: cada adaptador entrega alvo, entrada, saída (últimos 8 KiB) e recusa de cada ferramenta; o pedido de aprovação aponta a ferramenta; `--add-dir` da pasta de anexos; as gravações `claude-read-tool` e `claude-bash-echo` pelo motor dão as linhas de ferramenta esperadas; gravações sem vazamento |
| `engine/db.test.ts`, `paths.test.ts`, `server.test.ts` | Migração, transações, pasta de dados, HTTP base |
| `tests/i18n.test.ts`, `tests/theme.test.ts` | Catálogo pt-BR/en; tokens e contraste dos temas |
| `tests/desktop-access.test.ts` | Quem pode chamar cada canal da ponte do desktop: a lista inteira, e nada fora dela |
| `tests/ui/engine.test.ts` | Motor como processo filho do desktop: linha de pronto, parada pelo stdin, porta guardada |
| `engine/e3.test.ts` | E3 de ponta a ponta no motor: roteamento de guiar (nativo, reinício, anexos, plano diferente, depois de parar), fila (mover, editar segura a fila, apagar e desfazer, Retomar fila, sobrevive a reinício e a queda em cada failpoint), perguntas, plano, bifurcar, worktree, migração do banco do E2 |
| `engine/checkpoint.test.ts`, `engine/rewind.test.ts` | Pontos de volta byte a byte (CRLF, `autocrlf`, filtros), limites e motivos de pulo, segredos e pastas pesadas fora, ambiente hostil (`GIT_DIR`, `GIT_CONFIG_PARAMETERS`), uma ref por conversa, estado do Git da pessoa igual antes e depois; cada bloqueio da volta recusa sem tocar em arquivo, failpoints, `EBUSY` com desfazer, desfazer recusado quando o arquivo mudou |
| `engine/git.test.ts`, `engine/worktree.test.ts`, `engine/actions.test.ts` | Commit só dos caminhos marcados, push com e sem upstream, `confirm_default`, LFS, merge pela metade, PR pelo `gh` falso; worktree idempotente, `no_commits`, projeto intacto; ações: gerenciador pelo lockfile, nome validado, saída, parar mata a árvore, fechar mata tudo |
| `engine/providers/e3-adapters.test.ts` | Cada gravação nova pelo adaptador (guiar, perguntas, plano, tarefas, edição); Codex: guiar e pergunta reais, `turn/steer` e resposta de pergunta contra os tipos gerados |
| `tests/e3-gitaction.test.ts`, `tests/e3-diff.test.ts` | Uma linha por regra do próximo passo do Git; parse do patch, dobras, árvore, texto exato dos comentários de linha |
| `tests/chat-activity.test.ts`, `tests/chat-rows.test.ts`, `tests/chat-reduce.test.ts`, `tests/chat-drafts.test.ts` | Ajustes do E3, puros: o passo atual e o laço (mesma chamada 3 vezes, ciclo de 2 ou 3 chamadas), Parte feita (passo ok e depois parar, morte, falha ou recusa; reinício, nenhum passo ok ou só falhas fica normal), `turn.quiet` liga e desliga `quietSince`, sem limite de quantidade de anexos (só o arquivo grande demais fica de fora), passo com entrada ainda chegando, mensagem antes da primeira tentativa (repetida ou outro provedor) |
| `engine/e3-cancel.test.ts`, `engine/runtime.test.ts`, `engine/e3.test.ts` | Ajustes do E3 no motor: guiar ou parar com pedido ou pergunta aberta cancela (nunca recusa); aviso sem resposta aos 90 s, uma vez, desfeito por qualquer quadro, nunca com pergunta esperando, também com ferramenta aberta, e depois de um salto de sono; Reiniciar turno (primeiro na fila, para na hora, nunca nativo, fila não segura, idempotente pelo recibo e pela mensagem, antes do ack, queda logo depois do comando); assinatura da ferramenta (a `description` de um comando não conta) |
| `tests/ui/smoke-e3.cjs` | Passeio do E3 (trabalho à vista): um passo por linha do plano de teste, lista abaixo |
| `tests/ui/smoke-e2.cjs` | Passeio do E2 (chat do dia a dia): um passo por linha do plano de teste, lista abaixo |
| `tests/ui/look-redirect.cjs` | Leitura oculta de páginas em Electron real: redirecionamento e navegação nunca saem do site aprovado (`npx electron tests/ui/look-redirect.cjs desktop/look.cjs`) |
| `tests/ui/capture-covered.cjs` | Captura da página do painel em Electron real, com a janela minimizada e coberta: a imagem é a de agora e a janela volta a não desenhar (`npx electron tests/ui/capture-covered.cjs`) |
| `tests/ui/smoke.cjs` | Passeio no Electron: temas, idioma, movimento reduzido, larguras, reabrir; E1: faixa de versão não testada, faixa de recuperação, linha de descanso com "Voltar agora", lista de provedores |

### As 17 regras (`engine/rules.test.ts`)

1. Toda entrega não final tem um dono vivo (envio, parar, limite e espera, queda em cada ponto).
2. Nenhuma mensagem chega duas vezes à mesma sessão (mesmo id, quedas, steer).
3. Todo pedido de aprovação termina respondido ou cancelado (permitir, negar, parar, CLI sumiu, queda, prazo).
4. Expirado nunca vira aprovado.
5. O turno cortado continua no máximo 3 vezes em 5 min na mesma sessão; sem sessão, repete uma vez e nunca depois de agir.
6. Turno que agiu nunca roda em outro modelo.
7. A pessoa nunca espera atrás de rotina ou colega quando há vaga.
8. Nenhum agente espera outro segurando vaga.
9. O nível gravado é o usado.
10. Limite de uso não é erro passageiro (Codex e opencode).
11. Segredo nunca aparece no banco, em eventos ou recibos.
12. Fechar o app e o motor morto não deixam CLI viva (dentro e fora do processo). Inclui o neto que se soltou da CLI, também no Windows (ADR-031: reaper fora do job + WMI via `cscript`).
13. Silêncio não é fim.
14. Confirmação de interromper não é fim.
15. Desfazer recusa antes de tocar em arquivo.
16. Eventos antigos sempre são lidos (`engine/fixtures/`).
17. Mesmo comando devolve o mesmo recibo e não refaz efeito.

### Pulados de propósito

Cada um diz no próprio teste o que o destrava:
- Gemini: gravado em 04/11 com chave de API (turno, load, cancelar, permissão). No modo `--acp` a CLI não lê o próprio `~/.gemini/.env`: o gravador passa `GEMINI_API_KEY` só ao processo gravado. No app, a chave de API do Gemini ainda não tem caminho (o motor limpa chaves do ambiente de propósito); fica para o E4/E11.
- OpenAI-compatível local (stream, abort, modelo inexistente): instalar um modelo local.
- Tokens ao vivo contra o terminal (primeiro turno e turno retomado): só com `OPENWIZARD_LIVE=1` (gasta tokens de verdade). Veja a seção abaixo.

### Tokens ao vivo contra o terminal

`OPENWIZARD_LIVE=1 node --test --test-name-pattern="live tokens" dist/engine/acceptance.test.js` roda o Claude de verdade (haiku, "Responda só: ok", pasta temporária vazia, hooks da pessoa ligados): `claude -p` simples, o mesmo com `--strict-mcp-config` (o motor não passa servidores MCP), esse retomado com `--resume`, e dois turnos pelo motor. Aceite: prompt (input + cache_read + cache_write) do motor dentro de ±2% do terminal menos o delta de MCP, no primeiro turno e no retomado.

Medido em 30/10/2026 (claude 2.1.302, haiku):

| Corrida | input | cache_read | cache_write | prompt | saída | custo (US$) |
|---|---|---|---|---|---|---|
| `claude -p` simples (MCP da pessoa) | 2 | 17.140 | 15.228 | 32.370 | 4 | 0,00322 |
| `claude -p --strict-mcp-config` | 2 | 20.031 | 9.523 | 29.556 | 4 | 0,00211 |
| o mesmo com `--resume` | 2 | 20.031 | 9.560 | 29.593 | 4 | ~0,00211 (a CLI informa 0,00422: total da sessão) |
| motor, nível ask, 1º turno | 2 | 18.608 | 12.432 | 31.042 | 4 | 0,00267 |
| motor, nível ask, 2º turno (mesmo processo) | 2 | 21.499 | 9.578 | 31.079 | 4 | ~0,0021 (a CLI informava 0,0048: total da sessão) |

- Delta de MCP: 2.814 tokens a menos no motor.
- No nível ask o motor fica 1.486 tokens (5%) acima do terminal estrito, nos dois turnos. A causa é a flag `--permission-prompt-tool stdio`, que o pedido de aprovação precisa: o argv do motor sem ela deu 29.568 (+0,04%), e a gravação `claude-full` (nível full, sem a flag) deu 29.552 (−0,01%). O motor não acrescenta nada ao prompt.
- Por isso o teste roda o motor no nível full, comparando igual com igual, com ±2%. Essa versão do teste ainda não rodou ao vivo; a evidência é a gravação `claude-full`. O custo do canal de aprovação (~1,5k tokens de prompt por turno, quase tudo em cache depois do primeiro) fica registrado aqui.
- `total_cost_usd` da CLI é o total da sessão, não o do turno, e um `--resume` traz o total anterior. O adaptador grava só o passo desde o último resultado do processo. O primeiro turno depois de um resume tem custo estimado pelos tokens.

O passeio grava as capturas e um `report.json` em `OPENWIZARD_UI_OUT` (padrão: `<tmp>/openwizard-ui-e0`).

## E2: passeio do chat (`tests/ui/smoke-e2.cjs`)

`npm run build && node tests/ui/smoke-e2.cjs`. Capturas (1440 escuro por passo, mais claro e larguras; cada passo começa no escuro e toda captura com "claro" no nome confere que o fundo está claro) e `report-e2.json` em `OPENWIZARD_UI_OUT` (padrão `<tmp>/openwizard-ui-e2`). `OPENWIZARD_UI_ONLY=anexos,ctrl-k` roda só esses passos (os que dependem de um passo anterior falham sozinhos).

- **Claude falso.** O passeio escreve na pasta temporária `fake-bin/claude.cmd` (Windows), `fake-bin/claude` (sh) e `fake-bin/fake-claude.js`. `--version` responde a versão das gravações; senão o shim lê `fake-bin/scenario` (`<gravação ou caminho> [velocidade]`), põe as variáveis `OPENWIZARD_FAKE_*` ele mesmo (o motor limpa `OPENWIZARD_*` do ambiente da CLI) e roda `dist/engine/providers/fake-cli.js`. Também troca `<cwd>` da gravação pela pasta da conversa e usa a flag de sessão da gravação (`--resume` ou `--session-id`). O PATH e o HOME do motor apontam para a pasta temporária: só o Claude falso e o Git do sistema existem (config isolada: `GIT_CONFIG_GLOBAL` vazio, `GIT_CONFIG_NOSYSTEM=1`, `XDG_CONFIG_HOME` temporário). As pastas das conversas não são repositórios, então os pontos de volta rodam no repositório nu privado; o `linha-de-ferramenta` confere `cp.state === 'ok'` no turno, em todo sistema.
- **Sementes.** Antes de abrir o motor: agente "Ana" (`claude`, haiku, cor 1); "Receitas com laranja" (120 mensagens, 11 acertos de "laranja" no texto + 1 no alvo de uma ferramenta = 12); "Tabela e código" (tabela, código, mermaid, link `javascript:` e `<script>`); "Contexto longo" (sessão com 170k de 200k); "Passo que falhou" (turno com uma ferramenta que falhou e uma recusada). Linhas completas (entrega, sessão, turno, envio, resposta com o turno) e `engine/invariants.ts` conferido.
- **Falha em** qualquer erro de passo, `console.error`, violação de CSP, HTTP >= 400, erro de rede ou pedido fora da origem do motor; cortes de propósito (rede no "falha-e-tentar-de-novo", motor parado em "faixas") só valem dentro do próprio passo. Downloads: só os cabeçalhos, por `fetch` (clicar baixar no Electron abre a janela de salvar). As CLIs falsas que ficam vivas contam só se o pid ainda for de um processo `node` ou `claude` (um pid reaproveitado por outro programa não é alarme); o passeio nunca mata processo.
- **Janela do navegador** (passos de voz): sem preload, com `#token=`, e um prelúdio que põe `window.__openwizardVoice = { Recognition, synth, Utterance, clock }` falsos (o `voiceHooks` lê na hora). O relógio falso avança com `window.__advance(ms)` (limite de 2 min).
- **Janela offscreen** não tem foco: o passeio liga `Emulation.setFocusEmulationEnabled` (marcar como lida e área de transferência dependem dele). O prelúdio por CDP só roda com `Page.enable` antes de `Page.addScriptToEvaluateOnNewDocument`.

Passos: `rascunho-novo`, `sem-projeto-vira-projeto`, `enviar-e-transmitir`, `trocar-de-chat-nao-perde-rascunho`, `ime-nao-envia`, `falha-e-tentar-de-novo`, `linha-de-ferramenta`, `detalhe-so-ao-abrir`, `aprovacao-aprovar`, `aprovacao-recusar-com-motivo`, `recusa-diferente-de-falha`, `segurar-para-aprovar` (gravação derivada na pasta temporária: `claude-approval-allow` com `rm -rf x`; a recuperação do boot fecharia uma aprovação semeada), `parar-por-id`, `apagar-tem-desfazer-8s`, `limpar-tem-desfazer-8s`, `ctrl-f-3-de-12`, `ctrl-k`, `anexos`, `markdown-tabela-codigo`, `novas`, `contexto-e-compactar`, `faixas`, `ditado-desktop-nunca-mudo`, `ditado-falso`, `ditado-mesmos-tokens`, `ler-em-voz-alta`, `acessibilidade`, `larguras-900-560-400-1180-1024`, `claro`.

### Gravações do E2

`npm run build && npm run record -- claude read-tool` e `... claude bash-echo`: haiku, nível ask, pasta vazia só com `README.md` ("ok") e o `--add-dir` de produção. O `bash-echo` passa uma regra `ask` para `Bash(echo:*)` em `--settings` (as configurações da pessoa já permitem echo, e sem ela não haveria cartão). O gravador imprime `total_cost_usd` de cada resultado e junta a entrada da ferramenta, que chega em pedaços, num pedaço só antes de limpar (um caminho partido escapava da limpeza). Custo em 30/10/2026: US$ 0,0025 as duas.

### Ao vivo (`scripts/live-e2.mjs`)

`npm run build && OPENWIZARD_LIVE=1 node scripts/live-e2.mjs [--record] [--opencode]`: motor e interface de verdade no Electron, `OPENWIZARD_HOME` temporário, pasta temporária só com `README.md`, agente pela API (haiku, nível ask), uma conversa para tudo: "Responda só: ok." → ler o README → `echo oi` (aprovar) → `echo tchau` (recusar com "não precisa") → contar até 300 e Parar depois de 2 s → apagar a última mensagem e Desfazer. Uma captura por passo em `OPENWIZARD_UI_OUT/live` e `live.json`. Trava de gasto: `/api/usage` + o `total_cost_usd` das gravações feitas com `--record`; para acima de US$ 0,08. `--opencode`: um turno no modelo grátis do OpenCode.

Rodado em 30/10/2026 (claude 2.1.302, haiku): todos os passos ok, US$ 0,0076. No nível ask o Read do README pediu aprovação; `echo oi` e `echo tchau` rodaram sem cartão porque as configurações do Claude da pessoa já permitem echo (o passo anota e segue).

## E3: passeio do trabalho à vista (`tests/ui/smoke-e3.cjs`)

`npm run build && node tests/ui/smoke-e3.cjs`. Capturas `e3-*.png` (1440 escuro por passo, mais claro e larguras; cada passo começa no escuro e toda captura com "claro" no nome confere que o fundo está claro) e `report-e3.json` em `OPENWIZARD_UI_OUT` (padrão `<tmp>/openwizard-ui-e3`). `OPENWIZARD_UI_ONLY=guiar-enter,pergunta-1-9` roda só esses passos (alguns dependem do anterior e falham sozinhos). `OPENWIZARD_UI_REFS=<arquivo.json>` (`{passo: [caminhos de imagem]}`, guardado fora do repositório) põe em cada captura do `report-e3.json` as imagens com que ela é comparada.

- **Claude falso com arquivos de verdade.** O mesmo shim do E2, com duas diferenças: `fake-bin/scenario` é uma fila (cada spawn pega a primeira linha; a última fica), e cada linha aceita `CHAVE=valor` (vira `OPENWIZARD_FAKE_CHAVE`, como `STALL_AT`) e `FS=<ops.json>`: `[{at, write: {caminho: base64}, rm: [caminho]}]`, escritos na pasta da conversa logo depois da linha de saída `at`. `HOLD=n` segura a saída da linha `n` em diante até o passo chamar `letGo()`: o turno dura o que o passo precisa, sem tempo gravado. Assim um turno gravado (`claude-edit-file`) muda arquivos de verdade e os pontos de volta, o diff e a volta rodam num repositório real.
- **Esperas do motor.** O passeio abre o motor por `tests/ui/engine-waits.mjs`, que lê de `waits.json`, na pasta temporária, os tempos de `MS` (`engine/model.ts`) que o passo encurtou com `waits({...})`: o aviso sem resposta vem em 3 s e uma CLI que ignora o Parar é encerrada em 1 s. No fim de cada passo os tempos voltam. Os tempos de verdade (90 s e 10 s) são provados em `engine/runtime.test.ts`, com relógio manual.
- **Git isolado.** Repositório temporário `demo` (`README.md`, `.gitignore`, `package.json` com os scripts `hello` e `dev`, `package-lock.json`), identidade só dentro dele, `GIT_CONFIG_GLOBAL` vazio, `GIT_CONFIG_NOSYSTEM=1` e `HOME` temporário (também no motor). O `origin` tem endereço do GitHub, mas `pushInsteadOf` manda todo push para um repositório nu local; o `gh` é `engine/testbin/fake-gh.mjs` pelo PATH. Nada sai da máquina, nada do repositório ou da config da pessoa é lido ou escrito. No fim, stash e config do repositório (fora `branch.*`, que o push `-u` grava) têm de ser os mesmos.
- **Gravações derivadas** (só na pasta temporária): `claude-ask-question` com uma segunda pergunta (passo de revisão) ou com uma pergunta de 500 caracteres, `claude-read-tool` com a ferramenta trocada por `TodoWrite` e parada logo depois (a CLI testada não oferece ferramenta de tarefas no `-p`) ou com o mesmo Read 3 vezes e parada (laço), `claude-stop-during-tool` com a resposta tocada duas vezes (Reiniciar turno e depois a fila). `STALL_AT` nas gravações reais deixa uma ferramenta aberta (passo atual), uma pergunta esperando ou um passo feito antes de Parar.
- **Falha em** qualquer erro de passo, `console.error`, violação de CSP, HTTP >= 400, erro de rede ou pedido fora da origem do motor. Um passo que falha manda parar os turnos que ficaram rodando, para a Ana não ficar ocupada nos passos seguintes. O estado "Calculando mudanças…" segura o pedido do diff por CDP (`Fetch.enable`) até a captura. Nenhum processo é morto pelo passeio; as CLIs falsas que ficam vivas são contadas só se o pid ainda for `node`/`claude`.

Passos: `guiar-enter` (nativo com ferramenta aberta, reinício sem ferramenta, reinício com anexo), `enfileirar-ctrl-enter`, `fila-editar-segura-mover-apagar-desfazer`, `parar-segura-retomar`, `fila-sobrevive-reinicio`, `pergunta-1-9`, `pergunta-livre-anexo`, `pergunta-revisar`, `plano-implementar`, `plano-refinar`, `plano-cancelar`, `ajuste-plano-antes`, `plano-contagem`, `faixa-atividade-tarefas`, `mudancas-carregando`, `mudancas-turno`, `mudancas-escopo`, `mudancas-escuro`, `mudancas-nao-acompanhados`, `mudancas-revisado`, `mudancas-comentar-linha`, `mudancas-teclado`, `previa-arquivo`, `editar-a-partir-daqui-arquivos-desfazer` (arquivo com CRLF volta byte a byte), `editar-recusa-antes-de-tocar` (arquivo mexido depois: conteúdo e data intactos), `desfazer-pela-linha`, `editar-logo-depois-do-turno` (aberto com o último ponto de volta ainda guardando: "Conversa e arquivos" libera quando ele chega), `bifurcar`, `worktree-rascunho`, `worktree-card`, `worktree-falha-tentar-de-novo`, `git-chip-commit-push` (resposta atrasada do Git da conversa anterior não troca o chip, commit, push `-u`, PR pelo `gh` falso, push no ramo principal com confirmação), `git-explica-quando-nao-da` (em dia; merge pela metade), `acoes-projeto-terminal`, `painel-mais`, `ajuste-enter-durante-trabalho`, `ajuste-worktrees`, `passo-atual` ("Rodando echo", "Lendo README.md" na pílula), `laco-parar-guiar` (um aviso por turno, Guiar leva à caixa, dispensado não volta, Parar manda `turn.stop`, nunca para sozinho), `sem-resposta-90s` (o aviso vem em 3 s só no passeio: `data-quiet` e "Sem resposta do Claude há 1 min" sem parar nada, some com o quadro seguinte), `reiniciar-turno` (menu pelo teclado, `restart: true` com `mode: 'steer'`, "Reiniciado", a fila segue, um envio por mensagem), `pergunta-texto-no-fio` (recolhida, o texto responde; com duas, Enter reabre em 2 de 2), `pergunta-parar-fecha` (Parar no lugar de Enviar, selo "Parada", a CLI ouve o cancelamento), `parte-feita` (selo na cor de aviso nos dois temas; turno completo sem selo), `imagens-sem-teto` (seis imagens entram, sem aviso), `texto-longo-quebra` (500 caracteres sem espaço em 400 px na conversa, na fila e na pergunta; separador "Hoje"), `larguras-1440-900-560-400` (chip do modelo inteiro ao lado do título e do Git; "· N arquivos" quebrado sem ponto órfão; pílula com o passo, aviso de laço, Parte feita e menu de envio aberto em cada largura e tema), `claro`, `acessibilidade` (também papéis, nomes e anel de foco do menu de envio e dos botões do laço).

### Gravações do E3

`npm run build && npm run record -- claude <cenário>` (haiku, `--strict-mcp-config`, pasta temporária vazia; o gravador imprime `total_cost_usd`) e `npm run record -- opencode <cenário>` (modelo grátis). Custo de cada uma em 30/10/2026 (claude 2.1.302, opencode 1.19.3), pelo `total_cost_usd` do último resultado:

| Gravação | Prova | US$ |
|---|---|---|
| `claude-steer-late` | linha escrita fora de ferramenta: roda depois do `result` (dois resultados) | 0,0016 |
| `claude-steer-then-stop` | linha na fila durante o Bash e parar antes do `started`: começa depois e é cancelada | 0,0007 |
| `claude-steer-during-approval` | linha escrita com o pedido de aprovação aberto: roda depois de permitir | 0,0008 |
| `claude-ask-question` | `AskUserQuestion` por `can_use_tool` no nível ask; `updatedInput.answers` chega ao modelo | 0,0016 |
| `claude-question-full` | no nível full a CLI não oferece a ferramenta: a pergunta vem em texto | 0,0019 |
| `claude-plan` | `ExitPlanMode` por `can_use_tool`, recusa encerra o turno, nenhum arquivo | 0,0736 |
| `claude-edit-file` | um `Write` real (nível edits, repositório temporário) para pontos de volta, diff e volta | 0,0012 |
| `claude-todos` | o `-p` não oferece ferramenta de tarefas (o modelo procurou e não achou) | 0,0051 |
| `opencode-serve-question` | `question.asked` e a resposta | 0 |
| `opencode-serve-plan` | resposta do agente `plan`; nenhum `todo.updated` | 0 |

Total das gravações: US$ 0,0866. O turno de plano custou mais que todas as outras juntas (ADR-050).

### Ao vivo (`scripts/live-e3.mjs`)

`npm run build && OPENWIZARD_LIVE=1 node scripts/live-e3.mjs [--opencode] [--spent=<usd>]`: motor e interface de verdade no Electron, haiku, `OPENWIZARD_HOME` temporário, projeto = repositório temporário com `README.md` ("ok"), identidade só nele, `main` enviado a um repositório nu local, Git com config isolada. Passos em ordem de prioridade: (1) nível ask, `sleep 3 && echo a`, Permitir se pedir, Enter "Diga também: B" com a ferramenta rodando; (2) conversa nova com **Novo worktree**, plano → Implementar (agente no nível edits) → `a.txt` no worktree; (3) Mudanças mostra `a.txt`; (4) comentário na linha 1 → arquivo editado; (5) Editar a partir daqui com arquivos → `a.txt` volta → Desfazer; (6) Commit → Push (`-u`) → "Abrir PR só funciona com GitHub."; (7) guiar com texto correndo (reinício); (8) Ctrl+Enter na fila; (9) Parar → "Fila parada" → Retomar fila; (10) pergunta com a tecla 2; (11) bifurcar da primeira resposta; (12) `--opencode`: uma pergunta e um plano no modelo grátis. Uma captura e o custo de cada passo em `OPENWIZARD_UI_OUT/live-e3` (`live.json`).

Trava de gasto: o teto do estágio é US$ 0,10 contando as gravações (`--spent`, padrão = o `total_cost_usd` das gravações do E3), então o script para a cauda em min(US$ 0,06, teto − gravações − 0,004), lido de `/api/usage` depois de cada passo. Com as gravações acima sobram cerca de US$ 0,009: sem orçamento para um turno de plano (~US$ 0,07), o passo 2 pede o arquivo direto e anota em `live.json`. Passos sem modelo (3, 5 e 6) rodam mesmo depois da trava. A trava só vê turnos terminados: um turno cortado no meio (ex.: o script saiu com uma aprovação aberta) gastou sem aparecer em `/api/usage`. `engine-live.log` (na mesma pasta) guarda a saída do motor, erros da página e respostas HTTP >= 400.

Rodado em 02/11/2026 (claude haiku, opencode modelo grátis): passos 1, 7, 8, 10, 11 e 12 ok, US$ 0,0076 no app. No passo 1 o Enter guiou nativo (um turno só, resposta com B); no 7, por reinício; no 10 a tecla 2 respondeu "Verde"; no 9 Parar segurou a fila e Retomar fila rodou a mensagem (o script olhou a resposta cedo demais; corrigido). Os passos 2–6 ficaram sem prova ao vivo: o primeiro intento travou no rascunho do projeto (o rascunho segue o escopo da lateral; corrigido), e no último o Write no worktree pediu aprovação mesmo no nível edits e o script saiu com ela aberta (≈ US$ 0,001 fora da conta). Total do estágio: gravações US$ 0,0866 + ao vivo ≈ US$ 0,0086 ≈ **US$ 0,095** (teto US$ 0,10), por isso parou aí.

Ajustes do E3, rodado em 03/11/2026 (app de verdade, pasta vazia, dados isolados; claude haiku, opencode modelo grátis): passo na pílula e aviso de laço (Claude, 4 chamadas iguais: aviso na 3ª, Guiar foca a caixa, dispensado não volta), Parte feita depois de Parar, Reiniciar turno pelo menu (uma mensagem, "Reiniciado"), texto livre responde a pergunta e Parar fecha como "Parada" (Claude); pergunta de duas partes (tecla 1 e texto livre), guiar e parar com pergunta aberta ("Cancelada ao guiar", "Parada", nada recusado), arrastar na fila (B antes de A, rodou nessa ordem), voltar e desfazer com arquivo, sem resposta aos 90 s com comando calado (OpenCode). No Claude o aviso sem resposta não aparece durante um comando longo: a CLI manda quadros enquanto a ferramenta roda (o `sem-resposta-90s` cobre com a CLI falsa). US$ 0,029 no app.

### Gravações do Codex

`npm run build && npm run record -- codex <cenário> --model=gpt-5.6-luna` (esforço low, nível ask, pasta temporária vazia, login da assinatura). Gravadas em 04/11/2026 com codex 0.166.0: `turn` (texto "ok", uso, compactar), `steer` (guiar depois do primeiro delta), `interrupt`, `approval` (edição recusada), `two-turns` (o segundo turno no nível full, só pelo `turn/start`), `question` e `resume-turn` (processo novo retoma a thread do `steer` e roda um turno). Cada chamada ao modelo leva ~16k tokens de entrada (boa parte em cache); a saída de cada gravação ficou abaixo de 200 tokens.

- Guiar volta como um segundo `agentMessage` no mesmo turno: o adaptador põe uma linha em branco entre os dois (sem uma linha de ferramenta no meio), senão a resposta colava ("50B").
- No modo padrão o Codex não oferece `request_user_input` ("unavailable in Default mode"): a pergunta chega como texto, e `caps.questions` do Codex é `false`. O cartão de pergunta continua coberto pelo roteiro sintético.
- A limpeza guarda de `usedPercent` só "cheio ou não" (100 ou 0): o número fixo da limpeza parecia uma janela esgotada.

### Pulados de propósito no E3

- PR num GitHub de verdade: só o `gh` falso.
