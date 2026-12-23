<p align="center"><img src="ui/public/icon.svg" alt="OpenWizard icon: a wizard hat" width="104" height="104"></p>

<h1 align="center">OpenWizard</h1>

<p align="center">A free, open source desktop app where the AIs you already use work on your projects, side by side and as a team.</p>

<p align="center">
  <a href="https://downloads.openwizard.site/OpenWizard-1.1.0-x64.exe"><img src="docs/images/download-windows.en.svg" alt="Download for Windows" height="44"></a>
  &nbsp;
  <a href="https://downloads.openwizard.site/OpenWizard-1.1.0-arm64.dmg"><img src="docs/images/download-macos.en.svg" alt="Download for macOS (beta, Apple Silicon)" height="44"></a>
</p>

<p align="center"><b><a href="https://openwizard.site">openwizard.site</a></b></p>

<p align="center"><b>English</b> · <a href="README.pt-BR.md">Português (Brasil)</a> &nbsp;|&nbsp; <a href="#start-in-three-steps">Get started</a> · <a href="#privacy">Privacy</a> · <a href="CONTRIBUTING.md">Contribute</a></p>

<!-- To play the video inside the page, see "The film on the front page" in docs/RELEASING.md. This image stays as the fallback. -->
<p align="center">
  <a href="https://github.com/johnnybittencourt/openwizard/releases/download/v1.1.0/openwizard-short.mp4"><img src="docs/images/film-poster.jpg" alt="Watch the OpenWizard video (23 seconds): the app with four AI chats in one project, and a play button" width="100%"></a>
</p>

<p align="center"><sub>Video, 23 s, with sound. The click downloads it (9 MB).</sub></p>

## Why it exists

Each AI comes with its own window, its own history and its own idea of your project. If you use more than one, you become the messenger: copying answers from one to another and explaining the same things again.

OpenWizard puts them in one place, with the same files, notes and tasks. It uses the accounts you already have, and it does not sell AI usage.

## What you can do

Click a picture to see it in full size.

<table>
<tr>
<td width="50%" valign="top">
<a href="docs/images/several-ais.webp"><img src="docs/images/small/several-ais.webp" alt="Four chats in one project, each with a different AI. Claude has finished its page and lists the file it changed." width="100%"></a>
<h3>Put several AIs to work at once</h3>
Each chat has its own AI, and they can run at the same time. The sidebar shows who is working and who has finished.
</td>
<td width="50%" valign="top">
<a href="docs/images/bots-and-teams.webp"><img src="docs/images/small/bots-and-teams.webp" alt="A team drawn as a tree: Nora leads Theo, who reviews, Milo, who designs, and Iris, who tests. Each one uses a different AI." width="100%"></a>
<h3>Build a team of bots</h3>
Give a bot a name, a role and an AI. Call one with @ in a chat, or talk to the leader, who hands parts of the work to the others and brings the results back.
</td>
</tr>
<tr>
<td width="50%" valign="top">
<a href="docs/images/in-app-browser.webp"><img src="docs/images/small/in-app-browser.webp" alt="Claude filling in a coffee order in the in-app browser. In the chat, it says that the total is wrong for two drinks." width="100%"></a>
<h3>Let an AI use the browser, in front of you</h3>
Pages open inside the app. The AI reads, clicks and types there with its own cursor, and you can take over or stop it at any time.
</td>
<td width="50%" valign="top">
<a href="docs/images/kanban.webp"><img src="docs/images/small/kanban.webp" alt="A board with four columns, To do, Doing, Review and Done, with cards assigned to different bots." width="100%"></a>
<h3>See what is left on the kanban</h3>
You and the AIs share one board. Ask what is left, or ask an AI to move a card when the work is done.
</td>
</tr>
<tr>
<td width="50%" valign="top">
<a href="docs/images/second-brain.webp"><img src="docs/images/small/second-brain.webp" alt="The graph of the project notes, with the links of the note Summer pricing lit up." width="100%"></a>
<h3>Keep what the project learns</h3>
The second brain holds your project notes, linked to each other in a graph. The AIs can search them to answer you, keep a short log of what was done, save what you ask them to, and leave their own ideas for you to approve.
</td>
<td width="50%" valign="top">
<a href="docs/images/review-and-commit.webp"><img src="docs/images/small/review-and-commit.webp" alt="The changes of a chat: one line fixed in cart.js and a new test in cart.test.js, next to the explanation from Codex." width="100%"></a>
<h3>Review and commit</h3>
See every line an AI changed, leave a comment on a line for its next message, and mark files as reviewed. Then commit, push and open a pull request without leaving the app (this last step uses the GitHub or GitLab command-line tool).
</td>
</tr>
</table>

## The AIs it works with

You need an account with at least one of them. You can also connect a compatible service with an API key, or a model running on your own computer.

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

## Start in three steps

1. **Install.** Download the app for [Windows](https://downloads.openwizard.site/OpenWizard-1.1.0-x64.exe) or macOS ([Apple Silicon](https://downloads.openwizard.site/OpenWizard-1.1.0-arm64.dmg) or [Intel](https://downloads.openwizard.site/OpenWizard-1.1.0-x64.dmg)) and open it.
2. **Connect an AI.** If you already use one of them on this computer, the app finds it. If not, the first screen can install and sign in to Claude or ChatGPT.
3. **Open a project folder and ask for something.** You choose what each AI may do without asking you first.

> [!NOTE]
> Your system may warn you the first time, because the installers are not signed with a paid Microsoft or Apple certificate. On Windows: **More info > Run anyway**. On macOS: **System Settings > Privacy & Security > Open Anyway**.

## Privacy

OpenWizard runs on your computer. You do not need an OpenWizard account, and the app does not collect usage data. Your chats, notes and settings stay in a folder of your user.

Local does not mean offline. This is what leaves your computer, and where it goes:

| What | Who receives it |
|---|---|
| Your messages, and the files and pages an AI reads to answer you. Also short requests such as writing a chat title | The company behind that AI, through your account and under its rules |
| What you do on a website or in a service you connect, such as Notion or GitHub | That website or service |
| Checks for new versions of the app and of the AI tools, and for how much of your plan is left | Our download server, the npm registry and the AI companies |
| A project you choose to share | The person you invite. Over the internet it goes through our relay, encrypted end to end: the relay cannot read it |

## Contributing

Bug reports, ideas and code are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) explains how to run the app from source and what we expect from a change.

For a large change, please [open an issue](https://github.com/johnnybittencourt/openwizard/issues) first, so we can agree on the approach.

## Security

Found a vulnerability? Please do not open a public issue. [SECURITY.md](SECURITY.md) explains how to report it in private, how the app protects you, and what it does not protect.

## License and credits

OpenWizard is released under the [MIT License](LICENSE). Some parts were adapted from other open source projects: they are credited, with the fonts and logos, in [legal/THIRD_PARTY_NOTICES.md](legal/THIRD_PARTY_NOTICES.md).

The names and logos of the AIs belong to their owners. OpenWizard is not affiliated with them. Northwind Coffee, the project in the images, is fictional.
