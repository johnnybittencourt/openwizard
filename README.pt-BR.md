<p align="center"><img src="ui/public/icon.svg" alt="Ícone do OpenWizard: um chapéu de mago" width="104" height="104"></p>

<h1 align="center">OpenWizard</h1>

<p align="center">Um app gratuito e de código aberto para o computador, onde as IAs que você já usa trabalham nos seus projetos, lado a lado e em equipe.</p>

<p align="center">
  <a href="https://downloads.openwizard.site/OpenWizard-1.1.0-x64.exe"><img src="docs/images/download-windows.pt-BR.svg" alt="Baixar para Windows" height="44"></a>
  &nbsp;
  <a href="https://downloads.openwizard.site/OpenWizard-1.1.0-arm64.dmg"><img src="docs/images/download-macos.pt-BR.svg" alt="Baixar para macOS (beta, Apple Silicon)" height="44"></a>
</p>

<p align="center"><b><a href="https://openwizard.site">openwizard.site</a></b></p>

<p align="center"><a href="README.md">English</a> · <b>Português (Brasil)</b> &nbsp;|&nbsp; <a href="#comece-em-três-passos">Começar</a> · <a href="#privacidade">Privacidade</a> · <a href="CONTRIBUTING.md">Contribuir</a></p>

<!-- Para o vídeo tocar dentro da página, veja "The film on the front page" em docs/RELEASING.md. Esta imagem fica como reserva. -->
<p align="center">
  <a href="https://github.com/johnnybittencourt/openwizard/releases/download/v1.1.0/openwizard-short.mp4"><img src="docs/images/film-poster.jpg" alt="Assista ao vídeo do OpenWizard (23 segundos): o app com quatro chats de IA em um projeto e um botão de play" width="100%"></a>
</p>

<p align="center"><sub>Vídeo de 23 s, com som. O clique baixa o arquivo (9 MB).</sub></p>

## Por que ele existe

Cada IA vem com a sua janela, o seu histórico e a sua ideia do seu projeto. Quem usa mais de uma vira mensageiro: copia a resposta de uma para a outra e explica tudo de novo.

O OpenWizard reúne todas em um lugar só, com os mesmos arquivos, notas e tarefas. Ele usa as contas que você já tem e não vende uso de IA.

## O que dá para fazer

Clique em uma foto para ver em tamanho real.

<table>
<tr>
<td width="50%" valign="top">
<a href="docs/images/several-ais.webp"><img src="docs/images/small/several-ais.webp" alt="Quatro chats em um projeto, cada um com uma IA diferente. O Claude terminou a página dele e mostra o arquivo que mudou." width="100%"></a>
<h3>Várias IAs trabalhando ao mesmo tempo</h3>
Cada chat tem a sua IA, e todos podem rodar ao mesmo tempo. A barra lateral mostra quem está trabalhando e quem já terminou.
</td>
<td width="50%" valign="top">
<a href="docs/images/bots-and-teams.webp"><img src="docs/images/small/bots-and-teams.webp" alt="Um time desenhado como árvore: a Nora lidera o Theo, que revisa, o Milo, que cuida do design, e a Iris, que testa. Cada um usa uma IA diferente." width="100%"></a>
<h3>Monte um time de bots</h3>
Dê ao bot um nome, uma função e uma IA. Chame um deles com @ no chat, ou fale com o líder, que divide o trabalho com os outros e traz os resultados.
</td>
</tr>
<tr>
<td width="50%" valign="top">
<a href="docs/images/in-app-browser.webp"><img src="docs/images/small/in-app-browser.webp" alt="O Claude preenchendo um pedido de café no navegador do app. No chat, ele avisa que o total está errado para duas bebidas." width="100%"></a>
<h3>Deixe a IA usar o navegador, na sua frente</h3>
As páginas abrem dentro do app. A IA lê, clica e digita com um cursor próprio, e você pode assumir o controle ou parar quando quiser.
</td>
<td width="50%" valign="top">
<a href="docs/images/kanban.webp"><img src="docs/images/small/kanban.webp" alt="Um quadro com quatro colunas, a fazer, fazendo, revisão e feito, com cartões de bots diferentes." width="100%"></a>
<h3>Veja o que falta no kanban</h3>
Você e as IAs usam o mesmo quadro. Pergunte o que falta, ou peça a uma IA para mover o cartão quando o trabalho terminar.
</td>
</tr>
<tr>
<td width="50%" valign="top">
<a href="docs/images/second-brain.webp"><img src="docs/images/small/second-brain.webp" alt="O grafo das notas do projeto, com as ligações da nota Summer pricing acesas." width="100%"></a>
<h3>Guarde o que o projeto aprende</h3>
O segundo cérebro reúne as notas do projeto, ligadas entre si em um grafo. As IAs podem consultar as notas para responder, mantêm um diário curto do que foi feito, salvam o que você pede e deixam as ideias delas para você aprovar.
</td>
<td width="50%" valign="top">
<a href="docs/images/review-and-commit.webp"><img src="docs/images/small/review-and-commit.webp" alt="As mudanças de um chat: uma linha corrigida em cart.js e um teste novo em cart.test.js, ao lado da explicação do Codex." width="100%"></a>
<h3>Revise e faça o commit</h3>
Veja cada linha que a IA mudou, comente uma linha para a próxima mensagem e marque os arquivos já revisados. Depois faça commit, push e abra o pull request sem sair do app (este último passo usa a ferramenta de linha de comando do GitHub ou do GitLab).
</td>
</tr>
</table>

## As IAs que funcionam com ele

Você precisa de uma conta em pelo menos uma delas. Também dá para conectar um serviço compatível com uma chave de API, ou um modelo que roda no seu próprio computador.

<table align="center">
<tr>
<td align="center" width="125"><img src="docs/images/logos/claude.svg" alt="" height="28"><br>Claude Code</td>
<td align="center" width="125"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/logos/codex-dark.svg"><img src="docs/images/logos/codex-light.svg" alt="" height="28"></picture><br>Codex</td>
<td align="center" width="125"><img src="docs/images/logos/antigravity.svg" alt="" height="28"><br>Antigravity</td>
<td align="center" width="125"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/logos/opencode-dark.svg"><img src="docs/images/logos/opencode-light.svg" alt="" height="28"></picture><br>OpenCode</td>
</tr>
<tr>
<td align="center" width="125"><img src="docs/images/logos/gemini.svg" alt="" height="28"><br>Gemini CLI</td>
<td align="center" width="125"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/logos/cursor-dark.svg"><img src="docs/images/logos/cursor-light.svg" alt="" height="28"></picture><br>Cursor</td>
<td align="center" width="125"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/logos/copilot-dark.svg"><img src="docs/images/logos/copilot-light.svg" alt="" height="28"></picture><br>Copilot</td>
<td align="center" width="125"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/logos/grok-dark.svg"><img src="docs/images/logos/grok-light.svg" alt="" height="28"></picture><br>Grok</td>
</tr>
</table>

## Comece em três passos

1. **Instale.** Baixe o app para [Windows](https://downloads.openwizard.site/OpenWizard-1.1.0-x64.exe) ou macOS ([Apple Silicon](https://downloads.openwizard.site/OpenWizard-1.1.0-arm64.dmg) ou [Intel](https://downloads.openwizard.site/OpenWizard-1.1.0-x64.dmg)) e abra.
2. **Conecte uma IA.** Se você já usa uma delas neste computador, o app encontra. Se não, a primeira tela pode instalar o Claude ou o ChatGPT e entrar na sua conta.
3. **Abra a pasta de um projeto e peça algo.** Você escolhe o que cada IA pode fazer sem perguntar antes.

> [!NOTE]
> O sistema pode mostrar um aviso na primeira vez, porque os instaladores não têm a assinatura paga da Microsoft nem da Apple. No Windows: **Mais informações > Executar assim mesmo**. No macOS: **Ajustes do Sistema > Privacidade e Segurança > Abrir Mesmo Assim**.

## Privacidade

O OpenWizard roda no seu computador. Você não precisa de uma conta do OpenWizard, e o app não coleta dados de uso. Seus chats, notas e configurações ficam em uma pasta do seu usuário.

Rodar no computador não quer dizer funcionar sem internet. Isto é o que sai do seu computador e para onde vai:

| O quê | Quem recebe |
|---|---|
| Suas mensagens, e os arquivos e páginas que a IA lê para responder. Também pedidos curtos, como escrever o título de um chat | A empresa daquela IA, pela sua conta e com as regras dela |
| O que você faz em um site ou em um serviço que conectar, como Notion ou GitHub | Esse site ou serviço |
| Consultas de versão nova do app e das ferramentas de IA, e de quanto resta do seu plano | Nosso servidor de downloads, o registro do npm e as empresas das IAs |
| Um projeto que você decidir compartilhar | A pessoa convidada. Pela internet, ele passa pela nossa retransmissão, criptografado de ponta a ponta: ela não consegue ler o conteúdo |

## Como contribuir

Relatos de erro, ideias e código são bem-vindos. O [CONTRIBUTING.md](CONTRIBUTING.md) (em inglês) explica como rodar o app a partir do código e o que esperamos de uma mudança.

Para uma mudança grande, [abra uma issue](https://github.com/johnnybittencourt/openwizard/issues) antes, para combinarmos o caminho.

## Segurança

Encontrou uma vulnerabilidade? Não abra uma issue pública. A [política de segurança](docs/SECURITY.pt-BR.md) explica como avisar em particular, como o app protege você e o que ele não protege.

## Licença e créditos

O OpenWizard usa a [licença MIT](LICENSE). Algumas partes foram adaptadas de outros projetos de código aberto: os créditos deles, das fontes e dos logos estão em [legal/THIRD_PARTY_NOTICES.md](legal/THIRD_PARTY_NOTICES.md).

Os nomes e logos das IAs são dos seus donos. O OpenWizard não tem vínculo com eles. A Northwind Coffee, o projeto das imagens, é fictícia.
