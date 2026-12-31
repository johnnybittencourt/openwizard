# Outro computador como servidor

Deixe o OpenWizard rodando num computador sempre ligado (Windows ou macOS) e use pelo app, de qualquer lugar. As conversas, os agentes e as IAs ficam no servidor; o app só mostra e comanda.

São dois passos: **ligar o servidor** naquele computador e **Adicionar computador** no app.

## 1. Ligar o servidor

O servidor roda a partir do código. Você precisa do [Node.js 24](https://nodejs.org) e do Git. No terminal daquele computador:

```bash
git clone https://github.com/johnnybittencourt/openwizard.git
cd openwizard
npm ci
npm run build
npm link
openwizard serve
```

O `npm link` cria o comando `openwizard`. Ao iniciar, o servidor mostra um **link de pareamento** e um **código curto** (`ABCD-EFGH`), de uso único, válidos por 10 minutos. Deixe o terminal aberto: fechar o terminal desliga o servidor.

Precisa de outro código depois? Em outro terminal:

```bash
openwizard pair --role owner
```

Para atualizar, pare o servidor, rode `git pull`, `npm ci` e `npm run build` e ligue de novo. Os dados ficam.

### Acesso de fora, com HTTPS

> **Importante:** nunca exponha o OpenWizard em HTTP puro fora de `127.0.0.1`. Se o servidor escutar fora do próprio computador sem `--public-url https://...`, ele avisa ao iniciar.

Sem `--public-url`, o servidor fica só em `127.0.0.1` e o link de pareamento só abre naquele computador.

O jeito mais fácil de acessar de fora é o [Tailscale](https://tailscale.com), que cria uma rede privada entre os seus aparelhos, com HTTPS e sem abrir portas. Com ele instalado e conectado no servidor:

```bash
tailscale serve --bg 4420
openwizard serve --public-url https://meu-servidor.sua-tailnet.ts.net
```

Se você já tem um domínio, ponha um proxy com HTTPS na frente da porta `4420` e passe o endereço dele em `--public-url`.

| Opção | Para quê |
| --- | --- |
| `--public-url https://…` | O endereço pelo qual o app chega ao servidor. |
| `--port 4420` | Porta HTTP (padrão `4420`). |
| `--host 127.0.0.1` | Endereço de escuta (padrão `127.0.0.1`). |

## 2. Adicionar servidor no app

1. No app, abra **Configurações > Pessoas e aparelhos > Outros computadores** e clique em **Adicionar computador**.
2. Cole o **link** que o servidor mostrou. Ou digite o **código** (`ABCD-EFGH`) e o **endereço** do servidor (por exemplo `meu-servidor.sua-tailnet.ts.net`).
3. Dê um nome, se quiser, e confirme.

O app pareia na hora e o servidor aparece na lista, com o estado **No ar**, **Fora do ar** ou **Precisa parear de novo** (quando o aparelho foi revogado). Para usá-lo, clique em **Abrir** ou escolha o servidor no seletor do topo da barra lateral; **Remover** apaga o servidor e a sessão salva dele.

## 3. Entrar nas IAs do servidor (sem SSH)

Com o servidor aberto no app, vá em **Configurações > Suas IAs > Contas** e clique em **Entrar** na IA que quiser. O login roda **no servidor**, e o app mostra o que fazer:

- **Claude**: abra o link de login, entre e cole no app o código que aparecer.
- **Codex**: abra o link em qualquer aparelho e digite o código que o app mostra.
- **Antigravity**: abra o link, entre na conta Google e cole no app o endereço da página em que o navegador parar, mesmo que ela não carregue.

As outras IAs pedem o login no terminal do servidor. Quando há um comando para isso, a mesma tela mostra qual é.

As IAs precisam estar instaladas no servidor. Por exemplo, Claude e Codex:

```bash
npm install -g @anthropic-ai/claude-code @openai/codex
```

Depois de instalar, reinicie o servidor para ele achar as IAs novas e confira em **Contas**.

Num servidor seu, o navegador do painel funciona com sessões próprias: os sites em que você entrou em **Este computador** não aparecem lá. Capturas de tela, envio de arquivos daqui pelo navegador, atualizações do app e a lista de servidores ficam só em **Este computador**. Num projeto compartilhado por outra pessoa, o navegador do painel é o mesmo de uma página web comum.

## Pelo navegador, pessoas e aparelhos

O link de pareamento também abre direto num navegador (computador ou celular): confirme o nome do aparelho e clique em **Conectar este aparelho**.

### Compartilhar um projeto

Para trabalhar com outra pessoa, compartilhe só o projeto: ela não vê os outros projetos, as contas nem as configurações. Em **Configurações > Pessoas e aparelhos > Compartilhar**, escolha o projeto em **Novo compartilhamento**, gere o convite e mande o link.

- **De um servidor:** com `--public-url` num domínio seu com HTTPS, a pessoa entra de qualquer rede, a qualquer hora, pelo app ou pelo navegador. Se o endereço for do Tailscale, ela precisa ter acesso à sua rede do Tailscale. O projeto precisa estar no servidor.
- **Do seu computador, na mesma rede ou VPN:** ligue **Permitir na minha rede** antes de gerar o convite. A pessoa precisa do app, e o seu computador precisa ficar ligado. Se o endereço dele na rede mudar, gere outro convite.

Quem tem alguma permissão além de **Ver** também cria e edita as notas do Segundo Cérebro e os cartões do Kanban do projeto. Excluir é só com você. Quem só pode **Ver** apenas lê.

Quando um convidado pede algo às suas IAs, mudar arquivos ou rodar comandos espera a sua aprovação. Os seus conectores ficam de fora quando a IA tem como deixá-los; algumas, como Antigravity, Cursor e Copilot, não têm, então leia o que elas pedem antes de permitir.

Para encerrar, tire a pessoa ou encerre o compartilhamento na mesma tela. O acesso acaba na hora e o que ela tinha esperando é cancelado; uma resposta já em andamento termina.

### Conectar outro aparelho seu

Um aparelho pareado acessa tudo no servidor, como você: projetos, contas, conectores e configurações. Use só para os seus aparelhos; para outra pessoa, compartilhe um projeto. Para gerar o link, com o servidor aberto no app, clique em **Gerar link de pareamento** em **Pessoas e aparelhos > Compartilhar**. Ou rode no terminal do servidor: `openwizard pair`.

Para tirar o acesso de um aparelho, clique em **Revogar** ao lado dele em **Pessoas e aparelhos > Compartilhar**: a sessão perde o acesso na hora.
