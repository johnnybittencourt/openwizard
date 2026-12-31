# Another computer as a server

Leave OpenWizard running on a computer that is always on (Windows or macOS) and use it from the app, wherever you are. The chats, the agents and the AIs stay on the server; the app only shows and controls them.

There are two steps: **start the server** on that computer, and **Add computer** in the app.

## 1. Start the server

The server runs from the source code. You need [Node.js 24](https://nodejs.org) and Git. In the terminal of that computer:

```bash
git clone https://github.com/johnnybittencourt/openwizard.git
cd openwizard
npm ci
npm run build
npm link
openwizard serve
```

`npm link` creates the `openwizard` command. When it starts, the server shows a **pairing link** and a **short code** (`ABCD-EFGH`). They work once and last 10 minutes. Keep the terminal open: closing it stops the server.

Need another code later? In another terminal:

```bash
openwizard pair --role owner
```

To update, stop the server, run `git pull`, `npm ci` and `npm run build`, and start it again. Your data stays.

### Access from outside, with HTTPS

> **Important:** never expose OpenWizard over plain HTTP beyond `127.0.0.1`. If the server listens beyond its own computer without `--public-url https://...`, it warns you when it starts.

Without `--public-url`, the server stays on `127.0.0.1` and the pairing link only opens on that computer.

The easiest way to reach it from outside is [Tailscale](https://tailscale.com), which creates a private network between your devices, with HTTPS and without opening ports. With it installed and connected on the server:

```bash
tailscale serve --bg 4420
openwizard serve --public-url https://my-server.your-tailnet.ts.net
```

If you already have a domain, put a proxy with HTTPS in front of port `4420` and pass its address in `--public-url`.

| Option | What it is for |
| --- | --- |
| `--public-url https://…` | The address the app uses to reach the server. |
| `--port 4420` | HTTP port (default `4420`). |
| `--host 127.0.0.1` | Address to listen on (default `127.0.0.1`). |

## 2. Add the server in the app

1. In the app, open **Settings > People and devices > Other computers** and click **Add computer**.
2. Paste the **link** the server showed. Or type the **code** (`ABCD-EFGH`) and the server's **address** (for example `my-server.your-tailnet.ts.net`).
3. Give it a name, if you like, and confirm.

The app pairs right away and the server appears in the list as **Up**, **Down** or **Needs pairing again** (when the device was revoked). To use it, click **Open**, or choose the server in the switcher at the top of the sidebar. **Remove** deletes the server and its saved session.

## 3. Sign in to the server's AIs (without SSH)

With the server open in the app, go to **Settings > Your AIs > Accounts** and click **Sign in** on the AI you want. The sign-in runs **on the server**, and the app shows what to do:

- **Claude**: open the sign-in link, sign in, and paste the code you get into the app.
- **Codex**: open the link on any device and type the code the app shows.
- **Antigravity**: open the link, sign in to your Google account, and paste into the app the address of the page where the browser stops, even if it does not load.

The other AIs ask you to sign in from the server's terminal. When there is a command for it, the same screen shows it.

The AIs must be installed on the server. For example, Claude and Codex:

```bash
npm install -g @anthropic-ai/claude-code @openai/codex
```

After installing, restart the server so it finds the new AIs, and check them under **Accounts**.

On a server of your own, the browser in the panel uses its own sessions: the sites you signed in to on **This computer** do not appear there. Screenshots, sending files from here through the browser, app updates and the list of servers exist only on **This computer**. In a project someone else shared with you, the browser in the panel is the same as an ordinary web page.

## From a web browser, people and devices

The pairing link also opens directly in a web browser (computer or phone): confirm the name of the device and click **Connect this device**.

### Share a project

To work with someone else, share just the project: they do not see your other projects, accounts or settings. In **Settings > People and devices > Sharing**, pick the project under **New share**, make the invite and send the link.

- **From a server:** with `--public-url` on your own domain with HTTPS, they join from any network, at any time, in the app or the browser. If the address is a Tailscale one, they need access to your Tailscale network. The project must be on the server.
- **From your computer, on the same network or VPN:** turn on **Allow on my network** before making the invite. They need the app, and your computer needs to stay on. If its address on the network changes, make another invite.

People with any permission beyond **View** also create and edit the project's Second Brain notes and Kanban cards. Only you can delete them. People who can only **View** just read.

When a guest asks your AIs for something, changing files or running commands waits for your OK. Your connectors stay out of it when the AI has a way to leave them out; some, such as Antigravity, Cursor and Copilot, do not, so read what they ask before you allow it.

To end it, remove the person or end the share on the same screen. Access ends right away and what they had waiting is cancelled; an answer already in progress finishes.

### Connect another device of yours

A paired device reaches everything on the server, as you do: projects, accounts, connectors and settings. Use it only for your own devices; for someone else, share a project. To make the link, with the server open in the app, click **Generate pairing link** in **People and devices > Sharing**. Or run this in the server's terminal: `openwizard pair`.

To remove a device's access, click **Revoke** next to it in **People and devices > Sharing**: its session loses access right away.
