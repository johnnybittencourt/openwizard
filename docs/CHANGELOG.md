# Changelog

Formato inspirado em [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/). Versões seguem [SemVer](https://semver.org/lang/pt-BR/).

## [1.1.5] - 2026-12-31

- O programa roda sobre uma base mais nova (Electron 45), com as correções de segurança mais recentes. Recomendamos atualizar.
- O aviso de duas IAs no mesmo arquivo agora também conta o que elas mudam por comandos de terminal. Na dúvida sobre quem mudou, ele não aponta ninguém.
- O idioma pode ser escolhido já na primeira tela, e os textos do primeiro uso ficaram mais simples.
- A página de compartilhamento ficou mais curta, sem esconder os avisos de segurança ao criar um compartilhamento.
- Uma IA consegue tirar print do navegador do app também com o painel fechado, ou com a janela coberta ou minimizada.
- Gravar uma página aberta no painel volta a funcionar.
- Ao abrir uma pasta, a janela começa no último lugar que você usou.
- Ao conectar um serviço, há um só botão Cancelar enquanto o app espera o login.
- No Mac, esta versão precisa do macOS 13 ou mais novo. Quem está no macOS 12 continua na 1.1.4.

## [1.1.4] - 2026-12-31

- Em um projeto compartilhado, quem pode conversar também cria e edita notas do Segundo Cérebro e cartões do Kanban, e todos veem na hora. Quem só pode ver continua só lendo, e excluir continua com o dono.
- Se duas pessoas mudam a mesma nota ou o mesmo campo de um cartão, o app mostra os dois textos e você escolhe qual fica.
- No compartilhamento, um convidado não vê notas apagadas nem versões antigas que pareçam ter senha, e só o dono responde ao que o app pede em nome dele.
- Antes de uma IA trazer para o projeto um bot seu com mais acesso, ou de criar uma rotina que rode com mais acesso, o app pede a sua aprovação.
- Peça no chat um bot para fazer algo ou ficar de olho: a IA cria um bot de verdade, já com habilidades, que aparece em Bots e no projeto. Se precisar vigiar, ela cria a rotina junto, e o resultado chega no chat em que você pediu.
- O Segundo Cérebro se preenche sozinho: quando um trabalho termina e a IA não anotou, o app guarda no diário do projeto o que foi feito, decidido e descartado. Chats novos já começam sabendo disso. Anotar não gasta seu plano, e dá para desligar em **Configurações > Chats > Memória**.
- Dez conectores novos, com login pelo navegador: monday.com, PostHog, Neon, Datadog, Make, Pipedrive, Typeform, Evernote, Wix e Granola.
- Quando duas IAs editam o mesmo arquivo ao mesmo tempo, os dois chats e os cartões do Kanban avisam. Mudanças feitas por comandos de terminal ainda não entram nesse aviso.
- O consumo do plano no rodapé chega mais rápido e se atualiza também durante respostas longas, no Claude, no Codex e no Antigravity. O último número aparece assim que o app abre, e há um botão **Atualizar**. Quem assina o OpenCode Go também passa a ver o dele.
- O Kanban abre cerca de três vezes mais rápido com muitos cartões.
- O Kanban cabe na tela, também no painel lateral: cada coluna rola sozinha, e Concluído mostra só os cartões mais novos, com um botão para ver todos.
- O cartão ligado a um chat mostra como ele está: trabalhando, esperando você, sem sinal, parou com erro, no limite de uso ou pronto para revisar.
- A página Bots tem abas separadas: **Seus bots**, **Canais** e **Galeria**. Com muitos bots, dá para buscar e filtrar por projeto.
- A apresentação de um bot mostra as habilidades dele, e o aviso de atualização diz quando ela é das IAs e não do app.
- Não dormir funciona por dentro do OpenWizard no Windows, sem outro programa. Por padrão, a tela fica ligada enquanto uma IA trabalha.
- O conector avisa antes quando o serviço precisa de algo seu, como um plano ou a liberação do administrador, e diz em palavras simples por que um login foi recusado.
- O login dos conectores segue melhor as regras de cada serviço, como Miro, Supabase e Calendly, e dura mais quando o serviço oferece.
- As checagens automáticas do Claude não mexem mais no login enquanto uma resposta está em andamento.
- Na tela de mudanças, um arquivo não fica mais preso em "carregando" quando o computador está ocupado.
- IAs paradas fecham mesmo com o computador ocupado.
- A cópia de segurança não falha mais por causa de um arquivo que só parece banco de dados, como o Thumbs.db do Windows.
- Fórmulas matemáticas aparecem com todas as letras próprias.
- Quando uma IA passa uma tarefa, o que a tarefa pergunta aparece no chat que a passou, e você responde sem precisar abri-la.
- Continuar sozinho quando o pull request mudar: se uma verificação falha, surge um conflito ou alguém revisa, a IA do chat volta ao trabalho. Você liga em cada chat, isso usa a sua IA, e ela pausa depois de algumas vezes sem você.
- Uma rotina pode rodar antes um comando seu e só chamar a IA quando houver algo a fazer.
- Quando um conector precisa da sua confirmação, de uma resposta ou de um link aberto, isso aparece como um cartão no chat (Claude e Codex).
- Se uma mensagem parece ter uma chave ou senha, o app pergunta antes de enviar. Você sempre pode enviar.
- Um servidor local que a IA ligou continua rodando com o chat parado. Ele aparece no menu "...", com um botão Parar.
- Os projetos compartilhados percebem uma conexão que caiu e voltam sozinhos, e as IAs que um convidado empresta também.
- No pedido de um convidado, o Gemini e o Qwen agora também deixam de fora os conectores configurados na própria IA. Algumas IAs, como Antigravity, Cursor e Copilot, não têm como fazer isso, então leia o que elas pedem antes de permitir.
- Tirar um convidado, sair ou encerrar um compartilhamento agora diz o que acontece: o que estava esperando é cancelado, e uma resposta em andamento termina.
- Com várias IAs trabalhando no mesmo chat, o sinal de trabalho e o Parar acompanham todas.
- Uma tarefa que um bot passou aparece na lateral embaixo do chat do bot, seja qual for a IA que a faz.
- Chaves, conectores e notas salvos resistem a uma queda de energia. Se um arquivo não abrir, o app o guarda e avisa você.
- A cópia de trabalho de um chat antigo é refeita quando você escreve nele, e a limpeza nunca apaga commits que só existem ali.
- Uma IA que espera uma tarefa ou outro bot sempre fica sabendo como terminou, também depois de reiniciar ou quando uma IA foi arquivada.
- Enviar agora para um bot que outro bot chamou não deixa mais o primeiro sem a resposta.
- Arquivar um chat não perde mais o que um bot tinha pedido a outro.
- Retomar fila libera todas as IAs do chat, não só a principal.
- Fechar um chat enquanto o Claude renova o login não tira mais você da conta.
- O Microsoft 365 e outros conectores não perdem mais o login quando duas coisas o renovam ao mesmo tempo, e quem sai continua fora.
- Uma chave de API que você tirou não volta mais depois de reiniciar quando o disco estava cheio.
- Entrar de novo em um projeto compartilhado não deixa mais o seu nome antigo na lista, e outro computador não consegue fazer o app esquecer um projeto em que você entrou.
- As rotinas mantêm os horários quando o relógio do computador volta, e uma que espera um limite não segura mais a cópia diária.
- Voltar um chat não mexe nos arquivos quando ele mudou de pasta desde então.
- Restaurar uma cópia feita em outro computador encontra os anexos e as pastas dos chats.
- A cópia diária não pede mais espaço livre do que precisa quando a pasta dela fica em outro disco.
- Uma atualização mais nova não toma mais o lugar de uma que já espera o reinício.

## [1.1.3] - 2026-12-25

- Segurança: o pedido de um convidado não chega mais ao navegador, ao painel, ao terminal, ao bloco de notas nem aos conectores do dono (no Claude, no Codex e no OpenCode, também os servidores MCP configurados na própria CLI). Notas e cartões do projeto, a IA lê e propõe; o dono aprova.
- Segurança: uma IA que abre um chat chamando um bot com mais acesso, ou escreve de novo em uma tarefa com mais acesso do que ela, passa pela sua aprovação.
- Segurança: buscas automáticas, visualizações, worktrees e submódulos do Git nunca rodam programas definidos na configuração local do repositório (mantendo a configuração global/sistema da pessoa e Push/Pull/Commit explícitos).
- Segurança: cópias de segurança apagam segredos em pasta privada antes de gravar na pasta sincronizada; campos de cartão e Enter que acionam pagar/apagar/enviar sempre pedem aprovação; verificação de pasta de OpenCode e Gemini cobre plugins, comandos, instruções externas e atalhos; correspondência de padrões em `staysHere` roda em tempo linear.

- Compartilhar um projeto na mesma rede ou VPN, sem servidor: **Permitir na minha rede** em **Configurações > Pessoas e aparelhos**, desligado por padrão. O computador de quem compartilha só escuta enquanto a opção está ligada e há algo compartilhado.
- O link do convite abre uma página que leva ao app, direto no projeto. A página não recebe o código: ele fica depois do `#`.
- Os chats compartilhados mostram o nome de quem escreveu e se é o dono do projeto ou um convidado. O projeto compartilhado tem **Voltar aos meus projetos**.
- Memória por projeto: o que uma IA lembra em um projeto, na memória pessoal ou na do bot, só aparece nos chats dele. A própria IA separa: o que é sobre a pessoa vale em todos. Para corrigir, **Usar em todos os projetos** na tela de memória. O que já estava salvo continua valendo em todos.
- **Seu nome** também fica na tela de compartilhamento. Quem já entrou vê a mudança.
- Um convidado que chama um bot da equipe com `@` recebe a resposta desse bot. Antes, quem respondia era a IA do chat.
- Segurança: a resposta a um convidado não traz mais a pasta do projeto. A retransmissão local limita conexões, tamanho das mensagens, volume por convidado e origem.
- Segurança: um pedido de convidado não consegue mais esconder outro dentro dele, e uma conexão interrompida no meio não derruba mais o app.
- Segurança: cada projeto compartilhado abre em um endereço só dele, sem dividir cookies com o app local nem com outros compartilhamentos. A tela de entrar mostra para onde o convite leva, e a entrada não segue redirecionamentos.
- Segurança: **Tentar de novo** na mensagem de um convidado mantém o nome e os limites dele.
- Segurança: uma IA não assina uma memória como se fosse a pessoa, nem passa a frente do que a pessoa escreveu. O limite de memórias é por projeto.
- Bots e tarefas em paralelo: o coordenador pode dar a cada tarefa delegada a própria cópia do projeto, o chat avisa se duas IAs alteram o mesmo arquivo, passos longos ficam numa linha só e apertar **Parar** no coordenador também interrompe as tarefas delegadas.
- Provedores (Claude, Codex, OpenCode, Antigravity e ACP): novos avisos de limite do Claude (incluindo limite por modelo) e respostas fora de streaming; Codex preserva steers não lidos ao parar, evita texto duplicado após reconexão e ignora janelas de reset vencidas; OpenCode continua trabalhando na compactação, repassa aprovações de subagentes e marca comandos com código de saída diferente de zero; Antigravity/ACP separam parágrafos após pensamentos, mostram falhas/perguntas/planos/uso e avisam limite de passos ou modelo recusado; leitura de protocolo em LF preserva `U+2028`/`U+2029`.
- Conectores e segurança de terminal: conectores locais via `npx` resolvem o binário no chat, OAuth respeita escopos e `grant_types_supported`, renovação de token tenta de novo após queda de rede e um comando que a IA roda no terminal do app no Windows não usa mais um programa plantado na pasta do projeto.
- Ache o que foi dito: o Ctrl+K agora também busca dentro do texto dos chats, com ou sem acento, e abre o chat naquele ponto.
- A busca de arquivos funciona em projetos muito grandes, pula o que o Git ignora e não segura mais o app enquanto procura.
- Seus dados mais protegidos: se o banco estragar, o app abre com a cópia boa mais nova e diz qual é; restaurar uma cópia é tudo ou nada; a cópia diária é feita mesmo com o app sempre aberto.
- O app volta sozinho se o motor parar, e fechar pergunta antes quando uma IA está trabalhando.
- Um projeto que mudou de pasta pode ser apontado para a nova, ou sair da lista, em Configurações > Projetos.
- Chats longos mais leves: uma mensagem nova lê só o que a IA ainda não viu, e registros internos antigos não se acumulam mais.
- A resposta de uma tarefa delegada não se perde mais quando a IA que pediu desiste de esperar, e o coordenador fica sabendo quando uma tarefa falha.
- Uma tecla digitada na caixa de mensagem nunca aprova um pedido, e uma pergunta da IA espera você parar de digitar.
- O chat fica onde você está lendo enquanto a IA escreve e quando mensagens antigas carregam.
- Cada conta mantém o próprio uso. Trocar de conta ou entrar de novo vale a partir da próxima mensagem, e as mensagens em espera saem quando o limite acaba.
- Em um projeto dentro de um repositório maior, os arquivos abrem e salvam no lugar certo. Juntar um pull request para se ele mudou depois que você viu.
- As respostas sobrevivem a um disco cheio e ao fechar do app.
- Segurança: pagar, enviar ou apagar em uma página sempre pergunta. Uma IA que passa trabalho para outra com mais acesso pergunta a você antes. Abrir uma pasta não roda mais programas citados na configuração do Git dela, e a pergunta sobre a pasta também vale para OpenCode e Gemini.

## [1.1.1] - 2026-12-23

- Segurança: o que a IA digita em uma página (senha, token, código) não é mais gravado no histórico, nas aprovações nem nos eventos; o que versões anteriores gravaram é apagado do banco ao abrir. Cópias de segurança antigas ficam como estão.
- Segurança: a leitura oculta de uma página não sai do site aprovado; um redirecionamento para outro site pede nova aprovação antes de abrir.
- Segurança: a chave que cada IA recebe só vale para o próprio chat, os chats do mesmo projeto e as ferramentas do app. Antes, ela alcançava o terminal, o e-mail e as notas de outros chats e podia mudar agentes e rotinas de outros projetos.
- Segurança: um comando que só lê volta a pedir aprovação quando um atalho leva para fora da pasta ou quando a configuração Git do projeto roda um programa.
- Segurança: com o navegador desligado para as IAs, elas também não o abrem pelo painel. A pergunta de confiança da pasta mostra os comandos de `statusLine` e `fileSuggestion`.
- Segurança: atrás de um proxy, o limite de tentativas conta o endereço que o proxy viu. A sala de compartilhamento pertence à primeira chave que a abriu.
- O chat mantém a própria IA e o modelo ao reabrir o app, mesmo quando um bot respondeu primeiro.
- Trocar a conta ou o modelo de uma conversa, ou o fim de um turno, aparece sempre na hora. Às vezes a tela continuava mostrando o estado anterior.
- Permitir um site no navegador não trava mais o app.
- Sair de uma rotina logo depois de editar não perde a última mudança, e Rodar agora usa sempre o que você acabou de escrever.
- Rodar agora avisa quando a rotina ainda está ocupada, em vez de não fazer nada.
- Uma equipe que ainda tem uma IA removida volta a aceitar mudanças.
- Projetos Electron iniciados pela IA abrem normalmente.
- Os pontos de restauração funcionam assim que o Git é instalado ou a pasta ganha o próprio repositório, sem reiniciar o app.
- Em um Mac sem as ferramentas de desenvolvimento da Apple, o app não chama mais o instalador delas.
- Mac: a atualização entrega a versão certa para Apple Silicon a quem vem da 1.0.

## [1.1.0] - 2026-12-23

- A 1.1.0 sai para Windows e macOS. Saíram da entrega o pacote para Linux, o terceiro feed de atualização, o instalador de servidor (`install.sh`) e o comando dele em **Outros computadores**; o guia de `docs/user/servidor-remoto.md` (em inglês, `remote-server.md`) mostra como ligar o servidor a partir do código, e o app abre o do idioma escolhido.
- Site novo, em inglês e português: início com o filme e as telas do app, baixar, ajuda, privacidade, termos e segurança.

### Reescrita: ajustes do E3

- Mudanças: o arquivo escolhido durante o carregamento fica no topo até 10 s depois do último diff que chegou (antes, 10 s depois do clique; numa máquina lenta um diff tardio o empurrava).
- Gemini verificado com gravações reais (turno, carregar sessão, cancelar e permissão) pela chave de API; os 4 testes que esperavam por ele agora rodam.

- A pílula do turno diz o passo em curso ("Rodando echo", "Lendo README.md").
- Aviso de laço: a mesma chamada 3 vezes seguidas (ou um ciclo de 2 ou 3 chamadas repetido 3 vezes) mostra um aviso com Parar e Guiar, uma vez por turno; nunca para sozinho.
- Sem resposta do provedor há 90 s (sem pedido esperando; com ferramenta aberta também), a pílula avisa; nada é parado, e o interrupt aos 5 min continua igual.
- **Reiniciar turno** no menu ao lado de Enviar: a mensagem digitada vai primeiro, o turno para na hora e recomeça por ela; a fila continua. O menu também tem Guiar e Enfileirar, com teclado.
- Com a pergunta recolhida no chip, o texto da caixa ainda responde a ela (nunca guia); Enter numa pergunta de várias partes reabre o painel na que falta.
- Parar com uma pergunta aberta e nada escolhido fecha a pergunta como "Parada" (nunca "Recusado por você"); Parar aparece no lugar de Enviar.
- **Parte feita**: um turno que fez trabalho e depois foi parado, falhou ou seguiu depois de uma recusa ganha um selo na cor de aviso.
- Anexos sem limite de quantidade por mensagem (antes: 10 arquivos). Continuam 100 MB por arquivo e 250 MB por mensagem; um arquivo grande demais fica de fora com o nome no aviso, e os outros entram. Se o provedor recusar por imagens ou arquivos demais, a linha de falha diz isso em palavras simples.
- A mensagem aparece antes da primeira tentativa que a levou: uma tentativa que falhou e foi repetida, ou passada a outro provedor, fica depois dela.
- Uma mensagem guiada que o turno recusou (ou cujo envio voltou com erro) não fica presa a esse turno: ao reabrir a conversa, ela aparece no turno que de fato a recebeu.
- O aviso de troca de provedor aparece entre a tentativa que falhou e a que assumiu (antes vinha depois da segunda ao reabrir a conversa).
- O aviso de laço pega o mesmo comando repetido mesmo quando o agente reescreve a descrição ou o tempo limite; a pílula não mostra mais "Rodando" sem alvo enquanto a entrada da ferramenta chega.
- Texto longo sem espaços quebra na linha do tempo, na pergunta e na fila, sem rolagem de lado até 400 px.
- Editar a partir daqui aberto logo depois de um turno: "Conversa e arquivos" libera quando o ponto de volta acaba de ser guardado (antes dizia "não foi guardado" até fechar e abrir de novo).
- Codex no Windows: o cartão de aprovação e a linha da ferramenta mostram o comando que roda (`echo oi`), não o PowerShell que o embrulha; o caminho do PowerShell não marca mais o pedido como arriscado.
- Um bloqueio de segurança do Codex é "recusou este pedido", não um erro do provedor que deixava o modelo 10 min em descanso.
- Os avisos de descanso e troca de provedor dizem o nome e o motivo em palavras ("Codex com erro até 22:39."), não "codex provider.".
- Passeio do E2 com o Git do sistema no PATH (config isolada): confere que cada turno ganha ponto de volta no repositório privado, também no Windows.

### Reescrita: etapa E3 (trabalho à vista)

- Com o agente trabalhando, **Enter guia** e **Ctrl/Cmd+Enter enfileira** (um ajuste troca as teclas). No Claude, guiar entra no trabalho entre passos de ferramenta; sem ferramenta, com anexo ou com aprovação aberta, a resposta recomeça com a sua mensagem. O botão diz antes qual dos dois vai acontecer.
- Fila visível acima da caixa: editar (a fila espera você salvar), mudar a ordem (Alt+↑/↓), guiar agora, apagar com Desfazer. Parar segura a fila, e **Retomar fila** solta. A fila sobrevive a fechar o app.
- Perguntas do agente respondidas na própria caixa: teclas 1–9, resposta livre com anexos, revisão antes de enviar.
- Modo **Plano**: o agente estuda e propõe sem mudar arquivos; o cartão do plano tem Implementar, Refinar e Cancelar. Opcional: mostrar o plano antes de tarefas longas, com Implementar automático em 10 s.
- Faixa de atividade com as tarefas do agente (quando o provedor informa), subagentes, comandos e ações do projeto rodando.
- Aba **Mudanças**: o que cada turno mudou (ou a conversa toda, ou o que não foi commitado), árvore de arquivos, unificado ou lado a lado, "Revisado", comentário numa linha que vai como contexto na próxima mensagem, prévia do arquivo.
- **Editar a partir daqui**: volta a conversa e os arquivos juntos, com Desfazer. Recusa antes de tocar em qualquer arquivo quando não dá (você mexeu depois, outra conversa mexeu, arquivo grande, link...). Cada turno guarda um ponto de volta numa ref Git oculta, sem mexer no seu índice, ramos ou stash; pastas sem Git usam um repositório privado do app.
- **Bifurcar daqui**: uma conversa nova com as mensagens até ali.
- **Novo worktree** (opcional, em projetos Git): a conversa roda numa pasta separada num ramo novo, com um cartão do que foi montado.
- Chip do Git no cabeçalho com o próximo passo (**Commit**, **Push**, **Abrir PR**) e o motivo quando não dá; push direto no ramo principal pede confirmação; PR pelo GitHub CLI. Ações do projeto (scripts do `package.json`) com a saída na aba Terminal.
- Dez gravações novas (Claude e OpenCode) e um passeio do E3 no Electron, com Git isolado e remoto local; prova ao vivo opcional com trava de gasto.

### Reescrita: etapa E2 (chat do dia a dia)

- Os adaptadores entregam a entrada, a saída (últimos 8 KiB) e a recusa de cada ferramenta; o pedido de aprovação aponta a ferramenta; o Claude lê os anexos da conversa sem pedir (`--add-dir`).
- Duas gravações novas do Claude: ler um arquivo e rodar um comando aprovado. O gravador junta a entrada da ferramenta antes de limpar, para um caminho partido em pedaços nunca vazar.
- Passeio do E2 no Electron (29 passos: rascunho, envio, ferramentas, aprovação, parar, apagar e limpar com Desfazer, busca, anexos, Markdown, faixas, ditado, leitura em voz alta, acessibilidade, larguras, tema claro) no Windows, macOS e Linux.
- Prova ao vivo opcional no login da pessoa, com trava de gasto (`OPENWIZARD_LIVE_ONLY` repete um passo só).
- Revisão: eventos que chegam enquanto a conversa carrega não se perdem; prévia da barra lateral acompanha a resposta, sem Markdown; Desfazer nunca some antes dos 8 s; primeiro envio que falha mostra a bolha com Tentar de novo (também depois de recarregar).
- Revisão: passo recusado diz "Não executou" e não conta como feito; "Esperando aprovação" na linha enquanto o cartão espera; Tentar de novo mantém os anexos; erro de disco no envio de anexo não derruba o motor; conversas sem projeto ficam dentro de `OPENWIZARD_HOME`.
- Revisão: modelo e nível de acesso mudam pela pílula do cabeçalho; nome do agente acima das respostas; título legível até 900 px; avisos no fluxo (não cobrem a conversa); ditado mantém o foco na caixa, para a leitura e anuncia os estados.

### Reescrita: etapa E0 (fundação)

- Projeto novo: motor (`engine/`), interface (`ui/`), catálogo pt-BR/en (`shared/i18n/`), desktop (`desktop/`). As pastas `server/`, `client/` e `cli/` saíram; os recursos voltam etapa por etapa.
- Tema claro, escuro ou do sistema sem recarregar; movimento reduzido; fonte Inter empacotada; tela Aparência; larguras até 400 px.
- SQLite do motor seguro com dois processos na mesma pasta de dados.
- Provedor falso que toca gravações reais das CLIs, com limpeza de dados pessoais.
- O app desktop guarda a porta do motor, para as escolhas da página continuarem entre aberturas.

## 0.1.0 (não lançado)

Primeira versão pública.

### Agentes e provedores

- Auto-descoberta das CLIs instaladas e logadas (Claude Code, Codex, OpenCode, Gemini) no PATH, no npm global, em extensões do VS Code e do Cursor, no Homebrew e em pastas usuais. Na primeira abertura, um time com um agente por CLI logada. O login é lido só pelo comando de status de cada CLI.
- Chaves de API e provedores compatíveis com OpenAI (inclusive locais, como Ollama).
- "Novo agente" em poucos campos (função, ferramentas, provedor, modelo, cor), com o modelo mais barato que serve quando nenhum é escolhido.
- Botão **Entrar**, que abre o login oficial da CLI no terminal do app.
- Modelo reserva opcional por agente quando o modelo bate no limite de uso ou de contexto, sempre com aviso sob a resposta.

### Conversas e equipe

- Conversa 1:1 por agente e canais em grupo com `@menções`, modos "só menções", "todos" e "roteador" (opcional, com uma chamada extra ao modelo).
- Fila justa entre conversas ("Aguardando: ocupado em…"), pausar, retomar e parar, também pela CLI.
- Vários projetos, cada um com pasta, time, conversas, sessões e memória próprios; barra lateral em árvore Projeto → Canais → Agentes.
- Times exportáveis sem segredos nem histórico (`<id>.openwizard-team.json`), templates de time e cópia de agente para outro projeto.
- **Precisa de você**: um painel com aprovações pendentes, perguntas dos agentes, tarefas e rotinas que falharam e versão nova do app.
- Rotinas agendadas, com execução perdida rodando uma vez ao abrir, desligamento após 3 falhas seguidas e modo silencioso.
- Economia de tokens: sessões retomadas sem reenviar o que o agente já viu, rodadas curtas por padrão e sem chamadas ocultas da plataforma.

### Programar

- Atividade do agente dentro do chat: cada passo (ler, executar, editar, navegar) embaixo da mensagem, com a saída do comando e o diff da edição, e um resumo recolhido ao terminar.
- Editor Monaco com explorador, salvar com detecção de conflito, diff contra a última mudança do agente ou contra o HEAD e reverter.
- Terminal integrado (PTY real; Git Bash, cmd, PowerShell, zsh, bash), na pasta do projeto.
- Painel Git: status, diff, commits ligados à tarefa, worktree por conversa e GitHub pela CLI `gh`. Commit, push, merge e PR só com confirmação.
- Prévia web do servidor de dev do projeto, só depois de confirmar o comando.

### Segurança e auditoria

- Servidor só em `127.0.0.1`, checagem de `Host`/`Origin` e token por execução no desktop.
- Aprovação por padrão para qualquer ferramenta que não seja de leitura; no Claude também para arquivos fora das pastas do projeto. Comandos git de risco e comandos destrutivos sempre param para o dono.
- Registro de MCP: servidor só inicia aprovado, de novo a cada mudança de definição, com escopo por ferramenta. Log de auditoria local e redigido.

### Segundo Cérebro

- Notas Markdown por projeto ou num vault de notas Markdown, com wikilinks, backlinks, tags, busca FTS5, grafo, histórico com autoria e rollback.
- Agentes propõem notas na própria resposta, sem chamada extra; nada é gravado sem aprovação. Trechos relevantes vão ao agente só com permissão do projeto.
- `openwizard knowledge search|show|new`.

### Uso, dados e backup

- Tela Uso: hoje, 7 ou 30 dias, por agente, provedor e mensagem, com custo quando o provedor informa. Medidor de contexto e "Resumir conversa".
- Registro durável de eventos e de uso que sobrevive a reinícios.
- Backup e restauração verificados por sha256, uso de disco por categoria e limpeza com prévia.
- Escrita atômica, quarentena de arquivo corrompido e recuperação de tarefas interrompidas.
- Migrações versionadas da pasta de dados no boot, inclusive a cópia da pasta de nomes anteriores do produto.

### Plataformas

- App desktop para Windows e macOS. Instalador Windows por usuário (sem administrador, atalho no menu Iniciar, desinstalador) e zip portátil; `.dmg` para macOS (Apple silicon e Intel).
- Atualização com um clique a partir de uma pasta ou endereço https configurado pelo usuário, conferida por sha256. Desligada até haver uma origem.
- CLI `openwizard` no mesmo backend do desktop: `doctor`, `chat`, `history`, `tasks`, `project`, `team`, `git`, `worktree`, `backup`, `knowledge`, `config`.
- Interface em português do Brasil e inglês.

### Limites conhecidos

- Codex, OpenCode e Gemini não pedem aprovação por chamada e descartam o texto parcial ao pausar; o app avisa na conversa. O sandbox do Codex não restringe leitura.
- Não há sandbox de sistema: a pasta de trabalho e as worktrees não isolam o agente do resto do disco.
- Chaves de API ficam em texto claro nos arquivos de time e nos backups.
- O Gemini aparece com login "desconhecido" (a CLI não tem comando de status).
- A primeira indexação de um vault com milhares de notas bloqueia o boot por alguns segundos (cerca de 30 s com 10.000 notas); `/api/state` carrega todas as mensagens.
- Instaladores sem assinatura (aviso do SmartScreen no Windows, "Abrir mesmo assim" no macOS). Build Windows só x64.
- O app macOS foi validado no CI (testes e empacotamento do `.dmg`), ainda não por uso num Mac.
- A interface é percorrida de ponta a ponta por `npm run test:ui` (53 passos, provedor falso); ainda falta teste manual com as IAs reais.
- Só tema escuro. Algumas mensagens de erro de validação do servidor aparecem em inglês.
