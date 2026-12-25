# Security policy

[Português (Brasil)](docs/SECURITY.pt-BR.md)

## Reporting a vulnerability

Do not open a public issue. Use GitHub's private vulnerability report (the repository's **Security > Report a vulnerability** tab) with:

- what happens and its impact;
- steps to reproduce it (OpenWizard version, operating system, provider involved);
- a suggested fix, if you have one.

Never include real keys, tokens or personal data in the report. Use fake values.

We confirm that we received it as soon as we can, agree on a date for the fix, and credit you in the changelog if you want.

## Supported versions

Only the latest final version (`1.x`) gets security fixes. They go into `main` and ship in the next version; update the app to receive them.

## Threat model in short

This section describes how the current version protects you and where the limits are.

- **The local API.** In the desktop app, the engine only listens on `127.0.0.1`. With "Allow on my network" on (it is off by default) and a project shared, the app also opens a relay port. It accepts only private network and VPN addresses, carries messages encrypted end to end and does not serve the API to the network. On a server, `openwizard serve --host` can open it to the network: each device then joins with a single-use pairing link, and traffic is only encrypted if there is HTTPS or a VPN in front. In every case it refuses a `Host` other than its own (against DNS rebinding), refuses the `Origin` of another page and sends a strict CSP. The UI fetches nothing from outside the engine's origin (fonts and icons are included).
- **The API token.** Each run of the engine has a random token. Every call to `/api/*`, the event stream included, needs it in the `Authorization` header, compared in constant time, or gets a 401. On the desktop, the page receives the token through the bridge. In a browser, the engine shows once an address with the token in the fragment (`#token=`), which the page keeps only in that tab and removes from the address. The token never goes to logs or events. Details in [ADR-039](docs/DECISIONS.md).
- **The desktop app.** The window is isolated (`contextIsolation`, `sandbox`) and external links open in the system browser. The app's own page is only allowed to copy to the clipboard and show notifications. Sites opened in the panel's browser, or looked at by an agent, may only copy and go full screen: camera, microphone, location, reading the clipboard, notifications and opening another program are always denied without asking, and they cannot open files on this computer.
- **Pages from another computer in the app window.** The bridge to the computer belongs to the local page. A single list (`desktop/access.cjs`) says who may call each feature, and what is not on it does not exist. A project shared by someone else can only change the theme and return to this computer. A server you paired with can also use the panel's browser, only with http(s) pages and in sessions separate from yours, but it cannot capture the screen, read or send files from here, or touch updates, profiles or the server list.
- **The agent in the browser.** Opening an address with any tool (navigating, a new tab, the panel or looking at a page) follows the same approval per site. Right before clicking, typing or sending, the app checks that the open page still belongs to the approved site; if not, nothing is done and the agent has to read the page again. Paying, sending, deleting and typing passwords always ask, also on allowed sites and with full access: the app reads on the page itself what the click or the Enter key would press.
- **An agent's token.** It is only good for its own chat and the tools the app gives it. It can read and write to the other chats of the same project, and create or run that project's routines. The AIs it passes work to run at their own access level: when one has more access than the AI passing the work, the app asks you first, once for each AI in each chat. An answer that comes back to the AI that asked for it does not ask. Chats without a project count as one group. What it notes about the person counts in every project; what it notes about the work stays in its own. It never opens another project, the owner's routes (devices, keys, connectors, accounts, sharing), and never changes agents or answers an approval.
- **Other people's folders.** When a project brings its own settings for Claude, OpenCode or Gemini that run commands or allow actions by themselves, the app shows them and asks whether you trust the folder for that AI; until then they are not loaded. The other CLIs follow their own trust rules. Showing a folder's Git state and taking a restore point never run a conversion program (filter) that the repository itself names, except Git LFS and git-crypt; a commit, a new working copy and going back to a restore point still do, because Git needs it to store or bring back the right bytes.
- **Shared projects.** A guest only reads that project, without the machine's paths or the owner's spending, and access ends the moment it is withdrawn, also on screens already open. What a guest asks of the owner's AIs (with "Use my AIs") always runs at the level that asks before acting, also when one AI passes the request to another, and only the owner approves. On such a request the AI does not use what is the owner's own: browser, panel, terminal, notepad and connectors; it reads the project's notes and cards and can only propose changes, which the owner approves. Questions from an AI running above that level also go only to the owner. While someone else is in the project, its AIs neither receive nor look up the owner's personal memory. The AIs a guest lends run on the guest's machine without tools: they do not open files or run commands, and the project owner cannot allow it from afar. Only providers whose tools can be turned off are accepted. Restoring a backup does not give back access withdrawn after it was made.
- **The data.** It stays in a folder of your user. On every system except Windows, the app sets its data, backups, chats and notes to open only for your user. The CLI recordings used in tests go through a clean-up of personal data, and the recorder refuses to save a file that still has any.

What it does **not** protect: messages go to each agent's provider, under that provider's retention; another process of the same user can read the data folder and the CLIs' own credentials.
