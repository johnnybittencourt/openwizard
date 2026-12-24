import { GITHUB_REPOSITORY_URL as repo } from "../lib/site";
import type { Locale } from "./locales";

// The text pages. Each section is [id, heading, HTML]; the ids are part of public links, keep them the same in both languages.
export interface Doc {
  readonly title: string;
  readonly lede: string;
  readonly updated?: string;
  readonly sections: ReadonlyArray<readonly [id: string, heading: string, html: string]>;
}

export const DOC_SLUGS = ["help", "privacy-policy", "terms-of-service", "security-policy"] as const;
export type DocSlug = (typeof DOC_SLUGS)[number];

const en: Record<DocSlug, Doc> = {
  help: {
    title: "Help",
    lede: "The first steps, and answers to what people ask most.",
    sections: [
      ["install", "The system warns me when I open the installer", `<p>The installers are not signed with a paid Microsoft or Apple certificate. The first time, on Windows choose <strong>More info</strong>, then <strong>Run anyway</strong>. On macOS open <strong>System Settings</strong>, then <strong>Privacy &amp; Security</strong>, and choose <strong>Open Anyway</strong>.</p><p>Only download the app from this site or from our <a href="${repo}/releases">GitHub page</a>.</p>`],
      ["connect", "Connecting an AI", "<p>On the first screen, the app looks for the AIs you already use on this computer. It can also install and sign in to Claude or ChatGPT for you.</p><p>To add others later, open <strong>Settings</strong>, then <strong>Your AIs</strong>. There you can also add a compatible service with an API key, or a model running on your own computer.</p>"],
      ["cost", "What it costs", "<p>OpenWizard is free. The AIs are not ours: each one uses your account, with the plan and the limits you already have there.</p>"],
      ["access", "What an AI may do on its own", "<p>Each chat has an access level, below the message box:</p><ul><li><strong>Ask first</strong>: it asks you before it acts. New chats start here.</li><li><strong>Can edit</strong>: it changes the files of the project without asking.</li><li><strong>Full access</strong>: it does not ask.</li></ul><p>You can stop an AI at any time, and see everything it changed under <strong>Changes</strong>.</p>"],
      ["bots", "Bots and teams", "<p>Open <strong>Bots</strong> to create one: a name, a role and the AI it uses. In any chat, type @ to call it.</p><p>A team belongs to a project and has a leader. Talk to the leader and it hands parts of the work to the others. There are ready-made teams to start from.</p>"],
      ["routines", "A routine did not run", "<p>Routines run on your computer. It has to be on, with OpenWizard open, at the time you picked.</p>"],
      ["data", "Where my data is", "<p>In a folder of your user: <code>%LOCALAPPDATA%\\openwizard-next</code> on Windows and <code>~/Library/Application Support/openwizard-next</code> on macOS. Uninstalling the app on Windows does not delete it.</p><p>The app makes one backup a day and one before each update. In <strong>Settings</strong>, under <strong>Backup and system</strong>, you choose where the copies go.</p>"],
      ["update", "Updating", "<p>The app tells you when there is a new version and installs it when you say so. It refuses an update that is not signed with our key.</p>"],
      ["more", "Something else", `<p><a href="${repo}/issues">Open an issue on GitHub</a>, in English or Portuguese. Say what you did, what you expected and what happened, with the version shown in <strong>Settings</strong>. If you found a security problem, <a href="/security-policy">report it in private</a>.</p>`],
    ],
  },
  "privacy-policy": {
    title: "Privacy",
    lede: "OpenWizard runs on your computer. You do not need an account with us, and the app does not collect usage data.",
    updated: "December 23, 2026",
    sections: [
      ["local", "What stays with you", "<p>Your chats, notes, tasks, routines and settings stay in a folder of your user. We have no copy and no way to read them.</p>"],
      ["leaves", "What leaves your computer", "<p>Local does not mean offline. This is what goes out, and who receives it:</p><dl><dt>Your messages, and the files and pages an AI reads to answer you</dt><dd>The company behind that AI, through your account and under its privacy policy. This includes short requests the app makes for you, such as writing a chat title.</dd><dt>What you do on a website or in a service you connect</dt><dd>That website or service.</dd><dt>Checks for new versions and for how much of your plan is left</dt><dd>Our download server, the npm registry and the AI companies.</dd><dt>A project you choose to share</dt><dd>The person you invite, straight from your computer or your server. We host nothing in between.</dd></dl>"],
      ["sharing", "Sharing a project", "<p>Nothing is shared until you invite someone. The person sees only that project, and you can take the access away at any time.</p>"],
      ["website", "This website and the downloads", "<p>This site has no ads, no tracking cookies and no visitor statistics. The companies that host the site and the files may keep ordinary server records, such as the IP address and the file requested, for security and to keep the service running.</p>"],
      ["contact", "Questions", `<p><a href="${repo}/issues">Open an issue on GitHub</a>. Issues are public: do not include personal data.</p>`],
    ],
  },
  "terms-of-service": {
    title: "Terms",
    lede: "OpenWizard is free and open source, under the MIT License.",
    updated: "December 23, 2026",
    sections: [
      ["license", "License", `<p>You may use, change and share the app and its code under the <a href="${repo}/blob/main/LICENSE">MIT License</a>. Parts from other projects keep their own licenses, listed in the <a href="${repo}/blob/main/legal/THIRD_PARTY_NOTICES.md">third-party notices</a>.</p>`],
      ["providers", "Your AI accounts", "<p>The AIs are services of other companies. You use them with your own accounts, and their terms, prices and limits apply.</p>"],
      ["responsibility", "What the AIs do on your computer", "<p>An AI can read files, change them and run commands, within the access you give it. AIs make mistakes. Review what they did before you publish, send or pay for anything.</p>"],
      ["warranty", "No warranty", "<p>The software is provided “as is”, without warranty of any kind, as the MIT License says.</p>"],
      ["changes", "Changes", "<p>If these terms change, the new text and its date appear on this page.</p>"],
    ],
  },
  "security-policy": {
    title: "Security",
    lede: "How to tell us about a vulnerability, and how the app protects you.",
    updated: "December 23, 2026",
    sections: [
      ["reporting", "Report a vulnerability", `<p>Please do not open a public issue. <a href="${repo}/security/advisories/new">Report it in private on GitHub</a>, with the version, your system and the steps to reproduce it. Do not include real keys or personal data.</p>`],
      ["versions", "Versions we fix", "<p>Security fixes go into the latest version. Keep the app up to date to receive them.</p>"],
      ["model", "How the app protects you", "<ul><li>In the desktop app, the engine only listens on your own computer. Only if you turn on “Allow on my network” do invited people on the same network or VPN reach the project you shared.</li><li>The app only installs updates signed with our key.</li><li>New chats start with the AI asking before it acts.</li><li>Before an AI opens a site in the in-app browser, the same approval applies, site by site.</li><li>Sharing is off until you invite someone, and you can end it at any time.</li></ul>"],
      ["limits", "What it does not protect", `<p>Your messages go to the company behind each AI, which keeps them under its own rules. Another program running as your user can read the app's data folder. The <a href="${repo}/blob/main/SECURITY.md">full security policy</a> has the details.</p>`],
    ],
  },
};

const ptBR: Record<DocSlug, Doc> = {
  help: {
    title: "Ajuda",
    lede: "Os primeiros passos e as respostas para o que mais perguntam.",
    sections: [
      ["install", "O sistema mostra um aviso quando abro o instalador", `<p>Os instaladores não têm a assinatura paga da Microsoft nem da Apple. Na primeira vez, no Windows escolha <strong>Mais informações</strong> e depois <strong>Executar assim mesmo</strong>. No macOS, abra <strong>Ajustes do Sistema</strong>, depois <strong>Privacidade e Segurança</strong>, e escolha <strong>Abrir Mesmo Assim</strong>.</p><p>Baixe o app só deste site ou da nossa <a href="${repo}/releases">página no GitHub</a>.</p>`],
      ["connect", "Conectar uma IA", "<p>Na primeira tela, o app procura as IAs que você já usa neste computador. Ele também pode instalar o Claude ou o ChatGPT e entrar na sua conta.</p><p>Para adicionar outras depois, abra <strong>Configurações</strong> e <strong>Suas IAs</strong>. Lá também dá para conectar um serviço compatível com uma chave de API, ou um modelo que roda no seu computador.</p>"],
      ["cost", "Quanto custa", "<p>O OpenWizard é gratuito. As IAs não são nossas: cada uma usa a sua conta, com o plano e os limites que você já tem nela.</p>"],
      ["access", "O que a IA pode fazer sozinha", "<p>Cada chat tem um nível de acesso, abaixo da caixa de mensagem:</p><ul><li><strong>Perguntar antes</strong>: ela pergunta antes de agir. Os chats novos começam aqui.</li><li><strong>Pode editar</strong>: ela muda os arquivos do projeto sem perguntar.</li><li><strong>Acesso total</strong>: ela não pergunta.</li></ul><p>Você pode parar a IA quando quiser e ver tudo o que ela mudou em <strong>Mudanças</strong>.</p>"],
      ["bots", "Bots e times", "<p>Abra <strong>Bots</strong> para criar um: nome, função e a IA que ele usa. Em qualquer chat, digite @ para chamar.</p><p>O time é de um projeto e tem um líder. Fale com o líder, e ele divide o trabalho com os outros. Há times prontos para começar.</p>"],
      ["routines", "Uma rotina não rodou", "<p>As rotinas rodam no seu computador. Ele precisa estar ligado, com o OpenWizard aberto, na hora que você escolheu.</p>"],
      ["data", "Onde ficam os meus dados", "<p>Em uma pasta do seu usuário: <code>%LOCALAPPDATA%\\openwizard-next</code> no Windows e <code>~/Library/Application Support/openwizard-next</code> no macOS. Desinstalar o app no Windows não apaga essa pasta.</p><p>O app faz um backup por dia e um antes de cada atualização. Em <strong>Configurações</strong>, na página <strong>Backup e sistema</strong>, você escolhe onde ficam as cópias.</p>"],
      ["update", "Atualizar", "<p>O app avisa quando há uma versão nova e instala quando você mandar. Ele recusa uma atualização que não esteja assinada com a nossa chave.</p>"],
      ["more", "Outra coisa", `<p><a href="${repo}/issues">Abra uma issue no GitHub</a>, em português ou inglês. Conte o que você fez, o que esperava e o que aconteceu, com a versão que aparece em <strong>Configurações</strong>. Se achou um problema de segurança, <a href="/pt-BR/security-policy">avise em particular</a>.</p>`],
    ],
  },
  "privacy-policy": {
    title: "Privacidade",
    lede: "O OpenWizard roda no seu computador. Você não precisa de uma conta nossa, e o app não coleta dados de uso.",
    updated: "23 de dezembro de 2026",
    sections: [
      ["local", "O que fica com você", "<p>Seus chats, notas, tarefas, rotinas e configurações ficam em uma pasta do seu usuário. Nós não temos cópia nem como ler.</p>"],
      ["leaves", "O que sai do seu computador", "<p>Rodar no computador não quer dizer funcionar sem internet. Isto é o que sai, e quem recebe:</p><dl><dt>Suas mensagens, e os arquivos e páginas que a IA lê para responder</dt><dd>A empresa daquela IA, pela sua conta e com a política de privacidade dela. Inclui pedidos curtos que o app faz por você, como escrever o título de um chat.</dd><dt>O que você faz em um site ou em um serviço que conectar</dt><dd>Esse site ou serviço.</dd><dt>Consultas de versão nova e de quanto resta do seu plano</dt><dd>Nosso servidor de downloads, o registro do npm e as empresas das IAs.</dd><dt>Um projeto que você decidir compartilhar</dt><dd>A pessoa convidada, direto do seu computador ou do seu servidor. Nada passa por um servidor nosso.</dd></dl>"],
      ["sharing", "Compartilhar um projeto", "<p>Nada é compartilhado até você convidar alguém. A pessoa vê só aquele projeto, e você pode tirar o acesso quando quiser.</p>"],
      ["website", "Este site e os downloads", "<p>Este site não tem anúncios, cookies de rastreamento nem estatísticas de visita. As empresas que hospedam o site e os arquivos podem guardar registros comuns de servidor, como o endereço IP e o arquivo pedido, por segurança e para manter o serviço no ar.</p>"],
      ["contact", "Dúvidas", `<p><a href="${repo}/issues">Abra uma issue no GitHub</a>. As issues são públicas: não inclua dados pessoais.</p>`],
    ],
  },
  "terms-of-service": {
    title: "Termos",
    lede: "O OpenWizard é gratuito e de código aberto, com a licença MIT.",
    updated: "23 de dezembro de 2026",
    sections: [
      ["license", "Licença", `<p>Você pode usar, mudar e compartilhar o app e o código dele nos termos da <a href="${repo}/blob/main/LICENSE">licença MIT</a>. As partes que vieram de outros projetos mantêm as próprias licenças, listadas nos <a href="${repo}/blob/main/legal/THIRD_PARTY_NOTICES.md">avisos de terceiros</a>.</p>`],
      ["providers", "Suas contas de IA", "<p>As IAs são serviços de outras empresas. Você usa cada uma com a sua própria conta, e valem os termos, preços e limites dela.</p>"],
      ["responsibility", "O que as IAs fazem no seu computador", "<p>Uma IA pode ler arquivos, mudar arquivos e rodar comandos, dentro do acesso que você der. IAs erram. Confira o que elas fizeram antes de publicar, enviar ou pagar qualquer coisa.</p>"],
      ["warranty", "Sem garantia", "<p>O software é fornecido “como está”, sem garantia de nenhum tipo, como diz a licença MIT.</p>"],
      ["changes", "Mudanças", "<p>Se estes termos mudarem, o texto novo e a data aparecem nesta página.</p>"],
    ],
  },
  "security-policy": {
    title: "Segurança",
    lede: "Como nos avisar de uma vulnerabilidade e como o app protege você.",
    updated: "23 de dezembro de 2026",
    sections: [
      ["reporting", "Avisar de uma vulnerabilidade", `<p>Não abra uma issue pública. <a href="${repo}/security/advisories/new">Avise em particular no GitHub</a>, com a versão, o seu sistema e os passos para reproduzir. Não inclua chaves reais nem dados pessoais.</p>`],
      ["versions", "Versões que corrigimos", "<p>As correções de segurança entram na versão mais recente. Mantenha o app atualizado para receber.</p>"],
      ["model", "Como o app protege você", "<ul><li>No app para computador, o motor só responde ao seu próprio computador. Só se você ligar “Permitir na minha rede” é que os convidados na mesma rede ou VPN chegam ao projeto compartilhado.</li><li>O app só instala atualizações assinadas com a nossa chave.</li><li>Os chats novos começam com a IA perguntando antes de agir.</li><li>Antes de a IA abrir um site no navegador do app, vale a mesma aprovação, site por site.</li><li>O compartilhamento fica desligado até você convidar alguém, e você encerra quando quiser.</li></ul>"],
      ["limits", "O que ele não protege", `<p>Suas mensagens vão para a empresa de cada IA, que guarda conforme as regras dela. Outro programa rodando no seu usuário consegue ler a pasta de dados do app. A <a href="${repo}/blob/main/docs/SECURITY.pt-BR.md">política de segurança completa</a> tem os detalhes.</p>`],
    ],
  },
};

const DOCS: Record<Locale, Record<DocSlug, Doc>> = { en, "pt-BR": ptBR };
export const docFor = (locale: Locale, slug: DocSlug): Doc => DOCS[locale][slug];
