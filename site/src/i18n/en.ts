// Text may hold plain HTML links and <strong>; it is rendered as is. Every claim here must be true in the app's code.
export const en = {
  layout: {
    description:
      "A free, open source desktop app for Windows and macOS where the AIs you already use work on your projects, side by side and as a team.",
    homeLabel: "OpenWizard home",
    skip: "Skip to the content",
    help: "Help",
    download: "Download",
    language: "Language",
    license: "MIT License",
    terms: "Terms",
    privacy: "Privacy",
    security: "Security",
    disclaimer:
      "The names and logos of the AIs belong to their owners. OpenWizard is not affiliated with them. Northwind Coffee, the project in the images, is fictional.",
  },
  home: {
    title: "OpenWizard: the AIs you already use, side by side",
    heroTitle: "The AIs you already use, side by side on your projects.",
    heroSub: "OpenWizard is a free, open source desktop app. Each AI works in its own chat, or together as a team, with the same files, notes and tasks.",
    windows: "Download for Windows",
    mac: "Download for macOS",
    beta: "beta",
    otherDownloads: "Mac with an Intel chip? See all downloads",
    filmPlay: "Play the film, with sound",
    filmLabel: "The OpenWizard film, 1 minute 4 seconds",
    filmCaption: "The film: 1 min 4 s, with sound.",
    filmError: "The film did not load. Check your connection and reload the page.",
    features: {
      ais: {
        title: "Several AIs at once",
        body: "Each chat has its own AI, and they can run at the same time. The sidebar shows who is working and who has finished.",
        alt: "Four chats in one project, each with a different AI. Claude has finished its page and lists the file it changed.",
      },
      bots: {
        title: "Bots and teams",
        body: "Give a bot a name, a role and an AI. Call one with @ in a chat, or talk to the leader, who hands parts of the work to the others and brings the results back.",
        alt: "A team drawn as a tree: Nora leads Theo, who reviews, Milo, who designs, and Iris, who tests. Each one uses a different AI.",
      },
      browser: {
        title: "A browser the AI can use, in front of you",
        body: "Pages open inside the app. The AI reads, clicks and types there with its own cursor, and you can take over or stop it at any time.",
        alt: "Claude filling in a coffee order in the in-app browser. In the chat, it says that the total is wrong for two drinks.",
      },
      brain: {
        title: "Second brain",
        body: "Your project notes, linked to each other in a graph. The AIs search them to answer you, keep a short log of what was done, and leave their own ideas for you to approve.",
        alt: "The graph of the project notes, with the links of the note Summer pricing lit up.",
      },
      kanban: {
        title: "Kanban",
        body: "You and the AIs share one board. Ask what is left, or ask an AI to move a card when the work is done.",
        alt: "A board with four columns, To do, Doing, Review and Done, with cards assigned to different bots.",
      },
      review: {
        title: "Review and commit",
        body: "See every line an AI changed, comment on a line for its next message, and mark files as reviewed. Then commit and push from the app. With the GitHub or GitLab command-line tool installed, open the pull request too.",
        alt: "The changes of a chat: one line fixed in cart.js and a new test in cart.test.js, next to the explanation from Codex.",
      },
      routines: {
        title: "Automations",
        body: "Write a task once and pick the hour or the days. An AI or a bot does it at that time and leaves the result in the routine's own chat. The computer has to be on.",
        alt: "A list of four routines, such as Stock count every Monday at 09:00, run by Claude, OpenCode and Codex.",
      },
    },
    alsoTitle: "Also in the app",
    filesAlt: "A spreadsheet with the cost, price and margin of six drinks, open in the app next to the project files.",
    also: [
      ["Files", "Browse and edit the project. Spreadsheets, PDFs and images open right there."],
      ["Project commands", "Run the project's commands and see the output next to the chat."],
      ["Connectors", "Let the AIs use Notion, GitHub and other services you connect."],
      ["Plan usage", "See how much is left of your plans, for the AIs that report it."],
      ["Sharing", "Invite someone to one project, and only that project."],
      ["Backup", "One copy a day and one before each update, in the folder you choose."],
    ],
    aisTitle: "The AIs it works with",
    aisBody:
      "You need an account with at least one of them. You can also connect a compatible service with an API key, or a model running on your own computer. OpenWizard does not sell AI usage.",
    privacyTitle: "Your work stays on your computer",
    privacyBody:
      "You do not need an OpenWizard account, and the app does not collect usage data. Your chats, notes and settings stay in a folder of your user. What you send to an AI goes to the company behind it, through your account and under its rules.",
    privacyLink: "What leaves your computer, and where it goes",
    startTitle: "Start in three steps",
    steps: [
      ["Install", "Download the app for Windows or macOS (13 or newer) and open it."],
      ["Connect an AI", "If you already use one of them on this computer, the app finds it. If not, the first screen can install and sign in to Claude or ChatGPT."],
      ["Open a folder and ask", "You choose what each AI may do without asking you first."],
    ],
    source: "See the code on GitHub",
  },
  join: {
    title: "Shared project | OpenWizard",
    heading: "You were invited to a project",
    sub: "Open it in OpenWizard. You need to be on the same network or VPN as whoever invited you.",
    open: "Open in OpenWizard",
    noApp: "Don't have the app?",
    install: "Download it",
    again: "and then open this link again.",
    bad: "This invite link is incomplete. Ask for it again and open the whole link.",
  },
  download: {
    title: "Download OpenWizard for Windows and macOS",
    heading: "Download",
    sub: "Free, with no account to create.",
    version: "Version",
    windows: "Windows 10 and 11, 64-bit",
    arm: "Apple Silicon",
    intel: "Intel",
    file: "Download",
    warnTitle: "If your system shows a warning",
    warnBody: "The installers are not signed with a paid Microsoft or Apple certificate, so the first time you open the app you may see a warning.",
    warnWindows: "Choose <strong>More info</strong>, then <strong>Run anyway</strong>.",
    warnMac: "Open <strong>System Settings</strong>, then <strong>Privacy &amp; Security</strong>, and choose <strong>Open Anyway</strong>.",
    updates: "After that, the app tells you when there is a new version. It only installs updates signed with our key.",
    older: "Release notes on GitHub",
  },
};

type Widen<T> = T extends string ? string : T extends ReadonlyArray<infer Item> ? ReadonlyArray<Widen<Item>> : { readonly [Key in keyof T]: Widen<T[Key]> };

export type Messages = Widen<typeof en>;
