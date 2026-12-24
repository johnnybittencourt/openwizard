# OpenWizard relay

Sharing a project works between two ordinary computers on the internet: no server of your own, no port forwarding, nothing
else to install. Both apps keep a WebSocket to this relay, which pipes frames between them. It is a Cloudflare Worker with one
Durable Object per room (`worker.js`, `wrangler.toml`). The same protocol runs locally in `dev.ts`, which the tests and the UI
tours use.

The relay **can read nothing**, and keeps only the hash of each host's token. Everything between the two apps is end-to-end encrypted by the apps
(`engine/relay.ts`): X25519 key agreement, HKDF-SHA256 and AES-256-GCM. If the relay leaks, it exposes no data and no access.

## Deploy (after the owner approves)

```sh
npx wrangler login                                   # once, with the account that owns openwizard.site
npx wrangler deploy --config relay/wrangler.toml     # publishes wss://relay.openwizard.site
```

Do not deploy without the owner's go-ahead. The app's default relay is `wss://relay.openwizard.site`
(`shared/relay.ts` `DEFAULT_RELAY_URL`).

## Run your own

Anyone can run a relay. Deploy this folder to your own account (change `name` and `routes` in `wrangler.toml`), then set
**Settings > People and devices > Sharing > Advanced > Relay address** to `wss://your-relay.example.com` on the host's app and on the guests' apps. An invite
made on a host with a relay other than ours carries it in its app link (`openwizard://join?code=…&relay=…`); a guest who only
types the code uses their own setting. An empty setting turns the relay off: then invites work only through the host's own
address (same network, or a server of your own).

For development, `npm run build && node dist/relay/dev.js 8790` starts a local relay; run the app with
`OPENWIZARD_RELAY_URL=ws://127.0.0.1:8790` (the variable wins over the setting).

## How it works

- **Rooms.** A host holds a random secret token; its room is the first 8 Crockford base32 characters of `sha256(token)`. Only
  whoever holds the token can be the host of that room: the relay keeps the whole hash of the first token that opens it and
  refuses any other. A new host connection
  replaces the old one (close code 4409).
- **Invite codes.** `OW-RRRR-RRRR-SSSS-SSSS`: the room, then 40 random bits. The guest's app reaches the room and proves it
  knows the code with a tag (a hash of `scrypt(code)`), never the code itself. The code is single use, expires (1 h, 24 h or
  7 d), and dies with its share. The host checks everything else itself, as for any invite.
- **Handshake.** Guest → host: magic `OWR1`, a kind byte (1 = invite, 2 = joined session), an ephemeral X25519 key `G`, then
  the invite tag (16 bytes) or the person id and an HMAC proof made with the guest session's hash. Host → guest: `OWR1`,
  `0x10`, an ephemeral key `H`, the host's long-term key `S` and a key confirm (101 bytes), or `OWR1`, `0x11`, a reason.
  Keys = HKDF(DH(g,H) ‖ DH(g,S) ‖ psk), psk = `scrypt(code)` for an invite, nothing for a session. The guest pins `S` on its
  first join and refuses any other host afterwards, so the relay can neither read nor stand in for either side.
- **Frames.** Host ↔ relay: binary frames prefixed with a 4-byte channel id; text control frames `{t:'ready'}`,
  `{t:'open',ch}`, `{t:'close',ch}`, `ping`/`pong`. Guest ↔ relay: binary frames only, the first one must be the handshake.
  Inside the encryption: HTTP requests and streamed answers, replayed by the host against its own engine as the guest's
  session (pairing, webhooks and sign-in callbacks are never reachable through the relay).

## Limits and abuse

The relay is public and the code is open, so it defends itself (numbers in `shared/relay.ts` `RELAY_LIMITS`):

| Limit | Value | When hit |
| --- | --- | --- |
| Message size | 256 KiB | connection closed (4413) |
| Bytes per room per minute, both ways | 32 MiB | the sender is closed (4429) |
| Guest connections per host | 16 | refused (4429) |
| Guest connections per address per host | 4 | refused (4429) |
| Code lookups per address, and host connections per address | 30 a minute each | refused (4429), via the `LOOKUPS` rate-limit binding |
| Handshake | 512 bytes, within 10 s, must start with `OWR1` | closed (4400) |
| Idle guest | 15 min without a frame either way | closed (4408) |
| Host ping | every 5 min while connected; no pong by the next one | closed (4408); the app reconnects |

Anything that is not our handshake is closed at once. Connections that do nothing cost nothing: rooms use WebSocket
Hibernation, so an idle room is evicted from memory and only wakes for a frame or its 5-minute alarm.

## Free plan

At the time of writing Cloudflare's free plan includes, per day: 100,000 Worker requests, 100,000 Durable Object requests
(incoming WebSocket messages count 20 to 1) and 13,000 GB-s of Durable Object duration (hibernated rooms do not count);
SQLite-backed Durable Objects and the rate-limit binding are included. Check the current pricing page before relying on it.

When a limit is hit, new connections and messages fail until the day resets. The app then says **"Retransmissão
indisponível, tente mais tarde"** ("Relay unavailable, try again later"); shares reached directly (same network, or a server
of your own) keep working, and nothing is lost: the host keeps every conversation.
