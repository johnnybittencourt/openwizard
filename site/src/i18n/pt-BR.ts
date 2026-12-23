import type { Messages } from "./en";

export const ptBR: Messages = {
  layout: {
    description:
      "Um app gratuito e de código aberto para Windows e macOS, onde as IAs que você já usa trabalham nos seus projetos, lado a lado e em equipe.",
    homeLabel: "Início do OpenWizard",
    skip: "Ir para o conteúdo",
    help: "Ajuda",
    download: "Baixar",
    language: "Idioma",
    license: "Licença MIT",
    terms: "Termos",
    privacy: "Privacidade",
    security: "Segurança",
    disclaimer:
      "Os nomes e logos das IAs são dos seus donos. O OpenWizard não tem vínculo com eles. A Northwind Coffee, o projeto das imagens, é fictícia.",
  },
  home: {
    title: "OpenWizard: as IAs que você já usa, lado a lado",
    heroTitle: "As IAs que você já usa, lado a lado nos seus projetos.",
    heroSub: "O OpenWizard é um app gratuito e de código aberto para o computador. Cada IA trabalha no seu chat, ou todas em equipe, com os mesmos arquivos, notas e tarefas.",
    windows: "Baixar para Windows",
    mac: "Baixar para macOS",
    beta: "beta",
    otherDownloads: "Mac com chip Intel? Veja todos os downloads",
    filmPlay: "Assistir ao filme, com som",
    filmLabel: "O filme do OpenWizard, 1 minuto e 4 segundos",
    filmCaption: "O filme: 1 min 4 s, com som. O app aparece em inglês, mas também fala português.",
    filmError: "O filme não carregou. Confira a sua conexão e recarregue a página.",
    features: {
      ais: {
        title: "Várias IAs ao mesmo tempo",
        body: "Cada chat tem a sua IA, e todos podem rodar ao mesmo tempo. A barra lateral mostra quem está trabalhando e quem já terminou.",
        alt: "Quatro chats em um projeto, cada um com uma IA diferente. O Claude terminou a página dele e mostra o arquivo que mudou.",
      },
      bots: {
        title: "Bots e times",
        body: "Dê ao bot um nome, uma função e uma IA. Chame um deles com @ no chat, ou fale com o líder, que divide o trabalho com os outros e traz os resultados.",
        alt: "Um time desenhado como árvore: a Nora lidera o Theo, que revisa, o Milo, que cuida do design, e a Iris, que testa. Cada um usa uma IA diferente.",
      },
      browser: {
        title: "Um navegador que a IA usa na sua frente",
        body: "As páginas abrem dentro do app. A IA lê, clica e digita com um cursor próprio, e você pode assumir o controle ou parar quando quiser.",
        alt: "O Claude preenchendo um pedido de café no navegador do app. No chat, ele avisa que o total está errado para duas bebidas.",
      },
      brain: {
        title: "Segundo cérebro",
        body: "As notas do projeto, ligadas entre si em um grafo. As IAs consultam as notas para responder, mantêm um diário curto do que foi feito e deixam as ideias delas para você aprovar.",
        alt: "O grafo das notas do projeto, com as ligações da nota Summer pricing acesas.",
      },
      kanban: {
        title: "Kanban",
        body: "Você e as IAs usam o mesmo quadro. Pergunte o que falta, ou peça a uma IA para mover o cartão quando o trabalho terminar.",
        alt: "Um quadro com quatro colunas, a fazer, fazendo, revisão e feito, com cartões de bots diferentes.",
      },
      review: {
        title: "Revisão e commit",
        body: "Veja cada linha que a IA mudou, comente uma linha para a próxima mensagem e marque os arquivos já revisados. Depois faça commit e push pelo app. Com a ferramenta de linha de comando do GitHub ou do GitLab instalada, abra também o pull request.",
        alt: "As mudanças de um chat: uma linha corrigida em cart.js e um teste novo em cart.test.js, ao lado da explicação do Codex.",
      },
      routines: {
        title: "Automações",
        body: "Escreva a tarefa uma vez e escolha a hora ou os dias. Uma IA ou um bot faz na hora marcada e deixa o resultado no chat da própria rotina. O computador precisa estar ligado.",
        alt: "Uma lista de quatro rotinas, como a contagem de estoque toda segunda às 09:00, feitas por Claude, OpenCode e Codex.",
      },
    },
    alsoTitle: "Também no app",
    filesAlt: "Uma planilha com o custo, o preço e a margem de seis bebidas, aberta no app ao lado dos arquivos do projeto.",
    also: [
      ["Arquivos", "Navegue pelo projeto e edite. Planilhas, PDFs e imagens abrem ali mesmo."],
      ["Comandos do projeto", "Rode os comandos do projeto e veja o resultado ao lado do chat."],
      ["Conectores", "Deixe as IAs usarem Notion, GitHub e outros serviços que você conectar."],
      ["Uso dos planos", "Veja quanto resta dos seus planos, nas IAs que informam isso."],
      ["Compartilhar", "Convide alguém para um projeto, e só para ele."],
      ["Backup", "Uma cópia por dia e uma antes de cada atualização, na pasta que você escolher."],
    ],
    aisTitle: "As IAs que funcionam com ele",
    aisBody:
      "Você precisa de uma conta em pelo menos uma delas. Também dá para conectar um serviço compatível com uma chave de API, ou um modelo que roda no seu próprio computador. O OpenWizard não vende uso de IA.",
    privacyTitle: "Seu trabalho fica no seu computador",
    privacyBody:
      "Você não precisa de uma conta do OpenWizard, e o app não coleta dados de uso. Seus chats, notas e configurações ficam em uma pasta do seu usuário. O que você manda para uma IA vai para a empresa dela, pela sua conta e com as regras dela.",
    privacyLink: "O que sai do seu computador, e para onde vai",
    startTitle: "Comece em três passos",
    steps: [
      ["Instale", "Baixe o app para Windows ou macOS e abra."],
      ["Conecte uma IA", "Se você já usa uma delas neste computador, o app encontra. Se não, a primeira tela pode instalar o Claude ou o ChatGPT e entrar na sua conta."],
      ["Abra uma pasta e peça algo", "Você escolhe o que cada IA pode fazer sem perguntar antes."],
    ],
    source: "Ver o código no GitHub",
  },
  download: {
    title: "Baixe o OpenWizard para Windows e macOS",
    heading: "Baixar",
    sub: "Gratuito e sem criar conta.",
    version: "Versão",
    windows: "Windows 10 e 11, 64 bits",
    arm: "Apple Silicon",
    intel: "Intel",
    file: "Baixar",
    warnTitle: "Se o sistema mostrar um aviso",
    warnBody: "Os instaladores não têm a assinatura paga da Microsoft nem da Apple, então pode aparecer um aviso na primeira vez que você abrir o app.",
    warnWindows: "Escolha <strong>Mais informações</strong> e depois <strong>Executar assim mesmo</strong>.",
    warnMac: "Abra <strong>Ajustes do Sistema</strong>, depois <strong>Privacidade e Segurança</strong>, e escolha <strong>Abrir Mesmo Assim</strong>.",
    updates: "Depois disso, o app avisa quando há uma versão nova. Ele só instala atualizações assinadas com a nossa chave.",
    older: "Notas das versões no GitHub",
  },
};
