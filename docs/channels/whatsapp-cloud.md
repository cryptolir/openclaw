---
summary: "Official WhatsApp numbers through the AgentGlob WhatsApp router"
read_when:
  - Connecting an OpenClaw Agent to an Org's WhatsApp number
  - Changing the whatsapp-cloud plugin or the settings the dashboard writes
title: "WhatsApp Cloud"
---

# WhatsApp Cloud (plugin)

One official WhatsApp number per Agent, through the AgentGlob WhatsApp router. The plugin never talks to Meta and never
holds a Meta token. For WhatsApp Web (QR login) see [WhatsApp](/channels/whatsapp).

Direct chats only. Text, files both ways (16 MB at most), locations, contacts and button answers.

## Install

The AgentGlob dashboard does this when someone presses Connect. By hand:

```bash
node extensions/whatsapp-cloud/build.mjs ~/.openclaw/extensions/whatsapp-cloud
```

That folder holds `index.js`, `package.json` and `openclaw.plugin.json`, with no `node_modules`. No new gateway image is
needed.

## Settings

```json5
{
  channels: {
    "whatsapp-cloud": {
      enabled: true,
      phoneNumberId: "100000000000001",
      routerBase: "https://dashboard.example/api/runtime/whatsapp",
      sendKey: "...", // works at the router only
      forwardSecret: "...", // 32 characters or more
      verifyToken: "...", // 16 characters or more
      humanContact: "Dana, dana@example.com",
      dmPolicy: "open", // the router alone checks who may write
      allowFrom: ["*"],
    },
  },
  plugins: { entries: { "whatsapp-cloud": { enabled: true } } },
}
```

- `dmPolicy: "allowlist"` (the default) lets in only the phone numbers in `allowFrom`. `"*"` counts only with `"open"`.
- If `plugins.allow` exists and is not empty, add `whatsapp-cloud` to it.
- Put the folder in place **before** the settings, and remove the settings **before** the folder: OpenClaw refuses a
  config that names a channel it doesn't know.
- Adding the plugin restarts the gateway once. Later changes under `channels.whatsapp-cloud` restart only this channel.
- A setting that is missing is read from the env names of the Hermes adapter (`WHATSAPP_CLOUD_*`), if the container has them.

## Webhook

`/whatsapp-cloud/webhook` on the gateway's own port:

| Request                                         | Answer                               |
| ----------------------------------------------- | ------------------------------------ |
| `GET` with `hub.challenge` and the verify token | 200 and the challenge; 403 otherwise |
| `POST` signed with `x-hub-signature-256`        | 200, before the model runs           |
| `POST` with a wrong or missing signature        | 401                                  |
| Any, while the channel is not running           | 503, so the router tries again       |

A message that was already received, or is more than 15 minutes old, gets 200 and is dropped.

## Good to know

- Everyone gets a conversation of their own, also when `session.dmScope` is not set. The Agent's workspace and memory
  files are still shared by everyone who writes to it.
- People can use `/new`, `/reset` and `/stop`. All other chat commands are off, also for owners, until
  `commands.allowFrom["whatsapp-cloud"]` lists the phone numbers that may use them.
- A stop also drops the messages of that person that were still waiting.
- Being on the list gives no owner rights. Name owners in `commands.ownerAllowFrom` or `tools.elevated.allowFrom`.
- Files are sent only from the Agent's workspace, the temp folder and OpenClaw's `media/outbound` and `media/browser`.
  Never from `agents/` (keys, conversations) or `media/inbound` (what other people sent).
- The memory of received messages is lost on a gateway restart. A signed message under 15 minutes old could then be
  taken a second time.
- The plugin's own log lines keep only the last 4 digits of a phone number. OpenClaw's own debug lines in the log file
  inside the container still name the conversation, with the full number.
