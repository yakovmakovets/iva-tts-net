# Voice messages for Iva
**For Russian speech on your own infrastructure, start with [Silero HTTPS Server](https://github.com/yakovmakovets/silero-https-server).** Run the speech server on the same machine as [Iva](https://github.com/smixs/iva-agent) or on another machine. Without a Silero server, you can use the public [OpenRouter](https://openrouter.ai/) service alone. OpenRouter sends the text to a model provider and may charge for synthesis.<br>
[Русская версия](README.ru.md) · [MIT license](LICENSE) · [Plugin version 0.2.0](plugin.json)
## What the plugin does
`iva-tts-net` adds network text-to-speech (TTS) to Iva, a personal assistant you talk to in [Telegram](https://telegram.org/). Ask Iva to read a reply aloud, create a recording without sending it, or send a voice message to a specific recipient. Iva can delegate a task to a **helper**, a background session with permissions limited to that task.<br>
A **tool** is an operation the model can ask Iva to run. The [skill](skills/iva-tts-net/SKILL.md) tells the model when to use each tool. Choose a model that supports tool calls.
## What runs and where data goes
Iva runs the plugin in its own process. The plugin connects to speech servers using HTTPS (Hypertext Transfer Protocol Secure), including when Silero runs on the same machine. The plugin does not load the Silero model or open a listening port.
- **Silero** receives the text and voice name at the address you configure. The [server interface](https://github.com/yakovmakovets/silero-https-server#https-api) requires a login and a secret token. Check each address before adding credentials.
- **OpenRouter** can forward text to xAI for Grok or Google for Gemini. Each attempt can cost money even if Telegram delivery fails. For text that must stay on your infrastructure, configure only internal speech servers. A speech filter does not control Iva’s separate conversations with the language model.
- **Telegram** receives the recording and any approved introduction. Iva can store prompts and text in its own diagnostic logs if content logging is enabled. Keep secrets out of spoken text.
- Iva’s installation screen reads **Keys** and **Network** below. A Silero token is stored in the file named by `tokenFile`. The Network section lists fixed public hosts. The plugin also calls the Silero addresses in `services.json` and, for personal-account delivery, the local userbot at `127.0.0.1`. Iva already uses a Telegram bot token. The optional personal account connection uses a separate local token.
## Keys
`OPENROUTER_API_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_MCP_TOKEN`
## Network
api.telegram.org, openrouter.ai
## Compatibility

| Component | What you need |
|---|---|
| Iva | An installation with executable plugins and Telegram enabled. The adapters were tested with Iva 0.5.27. Saved Messages requires additional host support described below. |
| [Node.js](https://nodejs.org/) | The runtime that executes Iva and the plugin. Use the version required by Iva, at least 24 for the tested host. The plugin test suite also passed on 26.15.1. |
| [FFmpeg](https://ffmpeg.org/) | Install on Iva’s machine with `libopus`, the [Opus audio encoder](https://opus-codec.org/). Iva uses FFmpeg to convert OpenRouter audio and validate recordings, including Silero diagnostics. Telegram voice notes use the [Ogg container](https://xiph.org/ogg/) with Opus audio. |
| Telegram owner | Set `TELEGRAM_ALLOWED_USER_IDS` to one numeric Telegram user identifier (ID). `TELEGRAM_BOT_TOKEN` identifies Iva’s primary bot. Use your private conversation with that bot. |
| Personal account | A **userbot** is software that acts through your own Telegram account. Configure Iva’s userbot for personal-account delivery. Automated use may lead to account restrictions. |
## What you can ask
The [Iva adapter](host/iva.mjs) recognizes specific Russian commands. Send the Russian text without the surrounding quotation marks. The model interprets free-form requests.

| Message to Iva | Expected result | Tool |
|---|---|---|
| «Озвучь» or the 🔊 Озвучить button | Read the previous text reply aloud. | [`iva_tts_net__speak`](sh.iva/extension/tools/speak.ts) |
| «Ответь голосом. Какая сегодня погода?» | Give a new voice reply. | [`iva_tts_net__speak`](sh.iva/extension/tools/speak.ts) |
| «Отвечай голосом» / «Отвечай текстом» | Set the default reply mode to voice or text. Text is the initial setting. | [`iva_tts_net__voice`](sh.iva/extension/tools/voice.ts) |
| «Какие есть голоса Silero?» / «Какие есть голоса OpenRouter?» | Play samples for the named provider. OpenRouter samples can incur charges. | [`iva_tts_net__voice`](sh.iva/extension/tools/voice.ts) |
| “Prepare a recording of the readings. Do not send it.” | Create private audio and return a reference to the recording. | [`iva_tts_net__synthesize`](sh.iva/extension/tools/synthesize.ts) |
| “Which speech servers are configured?” | Show the server order and settings without synthesizing audio. | [`iva_tts_net__status`](sh.iva/extension/tools/status.ts) |
| «Проверь серверы озвучки» | Test every configured entry with real synthesis. | [`iva_tts_net__diagnose`](sh.iva/extension/tools/diagnose.ts) |
## Installation
1. Choose Silero, OpenRouter or both. For Silero, follow the [Linux installation](https://github.com/yakovmakovets/silero-https-server#установка-в-linux) or [Docker Compose instructions](https://github.com/yakovmakovets/silero-https-server#docker-compose). Docker Compose runs the speech server in containers. The plugin and the speech server are updated separately.
2. Review the plugin code and [Iva’s plugin guide](https://github.com/smixs/iva-agent/blob/main/docs/plugins.md). Run the commands from an interactive terminal as the system user running Iva. Installation can rebuild and restart Iva. Trust allows Iva to use the plugin’s response preferences and, on compatible hosts, retrieve private audio for delivery.
3. Use Iva’s management command `iva`. Choose one installation source. For a local copy, run the command from the parent of the `iva-tts-net` directory. Iva copies the directory. Keep the source directory for updates.

| Task | Command |
|---|---|
| Install a local copy | `iva plugin add ./iva-tts-net --trust` |
| Install from [GitHub](https://github.com/yakovmakovets/iva-tts-net) | `iva plugin add yakovmakovets/iva-tts-net --trust` |
| Check for `enabled` and `trusted` | `iva plugin list` |
| Enable or trust an existing installation | `iva plugin enable iva-tts-net` and `iva plugin trust iva-tts-net` |
| Update from the chosen source | `iva plugin update iva-tts-net` |
### Connect Iva and the personal Telegram account
The following adapters (integration scripts) connect the plugin to Iva’s running processes. Use absolute paths to the files installed in `custom/plugins/iva-tts-net/` inside Iva’s data directory. This keeps both adapters at the installed revision. Changes to startup commands belong in your service configuration.
1. **Iva process.** Insert `--import=/absolute/path/to/host/iva.mjs` immediately after `node` in the existing `node …/bin/eve.js start` command. Eve is Iva’s runtime. The [adapter](host/iva.mjs) expects Iva’s root as the working directory, `plugins/iva-tts-net/sh.iva/extension/lib/orders.ts` and `agent/extensions/iva_tts_net.ts`. Iva generates these paths during the build. The adapter registers in-memory hooks for commands, buttons and helper reports.
2. **Plugin delivery to other people.** In the existing userbot service replace the `serve.py` script argument with the absolute path to [host/userbot.py](host/userbot.py). Keep the same [Python](https://www.python.org/) interpreter, working directory containing `serve.py`, environment and data directory. The userbot needs write access and bearer authentication, where a token proves the caller has access. Run only one process per Telegram session.
3. **Local connection.** The plugin calls `http://127.0.0.1:8724/iva-voice-v1` on the same machine. Iva’s Model Context Protocol (MCP) integration supplies `TELEGRAM_MCP_PORT` and `TELEGRAM_MCP_TOKEN`. The defaults are port `8724` and the token in `telegram-userbot.token` in Iva’s data directory. Keep the endpoint local.
4. Restart the affected services. Check for `[voice] IVA adapter active` in Iva’s startup log. The adapter matches specific Iva source files. Repeat the check after every Iva update. If the adapter reports an incompatible host, check the paths and host version before using commands or approval buttons.
## First connection
Find Iva’s data directory, set by `ASSISTANT_DATA_DIR` or `data` relative to Iva’s working directory. Create `plugin-data/iva-tts-net/` inside the data directory. On Linux give only Iva’s system user access to the directory (`0700`) and private files (`0600`). Keep credentials outside the source repository.<br>
Save **one** of the following examples as `services.json` in the plugin data directory. JSON (JavaScript Object Notation) is the settings file format. `IVA_TTS_NET_CONFIG` can point to a different file. The plugin resolves relative Silero token and certificate paths from the directory containing the settings file.
### Silero only
Copy the [server certificate and client token](https://github.com/yakovmakovets/silero-https-server#подключение-ивы) as `main.crt` and `main.token`. The certificate lets the plugin verify the server. The private key stays on the speech server. Match `login` to the server login.
```json
{
  "services": [
    {
      "type": "silero",
      "name": "Silero",
      "url": "https://127.0.0.1:9443/v1/speech",
      "login": "iva",
      "tokenFile": "main.token",
      "caFile": "main.crt",
      "scope": "internal",
      "access": "private",
      "cost": "free",
      "timeoutMs": 95000
    }
  ]
}
```
`127.0.0.1` refers to the machine or container running Iva. For a different machine, replace the address with a reachable server name listed in the certificate. `caFile` supplies the trusted server certificate or certificate authority (CA) certificate. Omit `caFile` when Node.js already trusts the issuer.
### OpenRouter only
Create an [OpenRouter key](https://openrouter.ai/keys) for the application programming interface (API). Set `OPENROUTER_API_KEY` in the Iva process or save the key in `openrouter.key` in the plugin data directory. A non-empty environment variable takes precedence. Keep the key out of `services.json`. Use one or both model entries.
```json
{
  "services": [
    {
      "type": "openrouter",
      "name": "OpenRouter Grok",
      "model": "x-ai/grok-voice-tts-1.0",
      "timeoutMs": 120000
    },
    {
      "type": "openrouter",
      "name": "OpenRouter Gemini",
      "model": "google/gemini-3.8-flash-tts",
      "timeoutMs": 120000
    }
  ]
}
```
## How Iva chooses a speech server
To use both providers, put the objects from both examples in **one** `services` array, separated by commas. Put the preferred entry first. To add a second Silero server, copy the Silero object and set the second server’s name, address, login and file paths. The [configuration reader](sh.iva/extension/lib/silero.ts) reloads the list for each request.
- Give each entry a unique `name` of 1–64 characters without square brackets or control characters. Iva displays the name during a switch.
- `timeoutMs` sets the time limit for an attempt in milliseconds. Use an integer from 1000 to 1800000. The defaults are 60000 for Silero and 120000 for OpenRouter. Silero has a 3.5-second connection limit. Waiting times add up.
- For an explicit restriction, use «Озвучь только через бесплатный внутренний сервер» (free and internal) or «Используй только приватные серверы озвучки» (private only). With no restrictions, ordinary requests can use any configured entry. Each entry must match **all** requested labels, even after a failure.

| Label | Values | Meaning |
|---|---|---|
| `cost` | `free` / `paid` | Whether the account incurs a synthesis charge |
| `scope` | `internal` / `external` | Your own infrastructure or an outside provider |
| `access` | `private` / `public` | Restricted network or reachable from the internet |
### How to label servers
The administrator labels each Silero server. A missing label excludes a server when the request filters on that label. An internet-facing server you run can be `internal` and `public` and still require a login. OpenRouter always uses `external` and `public` and defaults to `paid`. The plugin does not check prices or account balances. Mark every billed Silero entry as `paid` to activate the safeguards below.
### What happens on failure
1. In an ordinary chat reply, Iva shows «Озвучиваю...» (“Preparing audio”). The plugin tries eligible entries one at a time, skips OpenRouter without a key and stops at the first usable recording. A switch shows the next name, for example «Озвучиваю... [Silero]».
2. Before sending text to paid Silero, the plugin checks readiness with `GET /health`. The plugin can move on if a server is unavailable before submission or explicitly rejects the request, for example due to rate limits. **If a paid synthesis request may have been processed, the plugin stops.** A lost response or a 503 response after submitting text to paid Silero can mean `UNCONFIRMED`. Check the provider before authorizing another attempt.
3. Iva removes the progress message after successful delivery. A Telegram delivery error never triggers another synthesis attempt.
4. When ordinary attempts run out, Iva shows «Сервер озвучки недоступен» (“Speech server unavailable”). For an existing reply (`source=previous`) the original text stays in place. For a new reply (`source=new`) Iva includes the answer starting on the next line. `ok: true, unavailable: true` describes the text response only.
## Voice selection and spoken numbers
Choose a button below a sample or send «Голос aidar» for Silero or «Голос charon» for OpenRouter. The plugin remembers one preference per provider. Voice selection leaves the server order intact. For example, if Silero succeeds first, selecting `charon` will have no effect on that recording.

| [Voice catalogue](sh.iva/extension/lib/catalog.ts) | Voice names |
|---|---|
| [Silero](https://github.com/yakovmakovets/silero-https-server) v5.5 | `kseniya` (female, default), `xenia` (soft female), `baya` (female), `eugene` and `aidar` (male) |
| OpenRouter · [xAI Grok Voice TTS 1.0](https://openrouter.ai/x-ai/grok-voice-tts-1.0) | `eve` (female, upbeat, British accent, OpenRouter default) |
| OpenRouter · [Google Gemini 3.8 Flash TTS](https://openrouter.ai/google/gemini-3.8-flash-tts) | `erinome` (clear female), `charon` (informative male), `iapetus` (clear male) |
### Model and voice preferences
An OpenRouter entry with `model` uses a voice supported by that model. Omit `model` to let the selected OpenRouter voice determine the model. `IVA_TTS_NET_VOICE` sets the initial preference. In voice names, `.local` means Silero even on a remote machine, and `.cloud` means OpenRouter.
### Numbers and units
The [model instructions](sh.iva/extension/instructions.md) tell Iva to write out numbers and units in the spoken language before approval or synthesis. Iva should preserve signs, precision, leading zeros and ranges. For example, “23.8 °C and 55%” becomes “twenty-three point eight degrees Celsius and fifty-five percent”. Check the preview. In literal commands, write out numbers yourself. The [delivery limits](sh.iva/extension/lib/orders.ts) are 8,000 characters of spoken text after expansion and 2,000 characters for the separate introduction.
## Sending a voice message
### Choose the destination

| Requested destination | Sender and route |
|---|---|
| Your conversation with Iva | Iva’s bot. The plugin maps `me` and your own numeric Telegram ID to this chat. |
| Saved Messages / «Избранное» | Your personal Telegram account. Requires Iva’s `telegram_deliver` tool with `destination=saved_messages`. |
| A contact, another person or an existing group conversation | Your personal account through [the userbot adapter](host/userbot.py). The recipient must be reachable by that account. |
### Saved Messages support
For Saved Messages, use an Iva installation that provides both `telegram_deliver` and `mediaArtifactResolver`, the host interface that retrieves recordings from trusted plugins. Check the [tool instructions](skills/iva-tts-net/SKILL.md). Iva prepares the exact destination and message (`prepare`), waits for your confirmation and uses the returned `operationKey` to send (`deliver`) or check the result (`status`). The host destination for the bot chat is `iva_bot_chat`. If Saved Messages support is missing, stop and ask the owner how to proceed. Never substitute `me`.
### Direct command without a button
Send **one original text message** in your private chat with Iva. The first line contains the command and exact address. Everything below the first line is spoken verbatim.
```text
/voice_helper me
Встреча начнётся в четыре часа.
```
Use `/voice` for immediate execution or `/voice_helper` for a background task. For someone else, replace `me` with an exact `@username` or a numeric Telegram ID the personal account can resolve. Group IDs are negative. Forwarded commands cannot authorize delivery. Use a free-form request to specify server restrictions.
### Request with a preview
> Summarize the last three news items for the contact named “Project coordinator”. Use only private speech servers. First send “Iva here. I was asked to send you a voice message.” as a separate text, then send the spoken summary through a helper.
1. Iva prepares one operation per recipient and recording. Iva looks for an exact contact or conversation name. If several names match, supply a unique address. A reachable username works outside the address book. Bots and broadcast channels are excluded.
2. Check the recipient, ID, sender, server order, introduction and full text in the private bot chat. The final part of the preview contains «Отправить» (Send) and «Отмена» (Cancel). You have ten minutes to approve. Prepare a fresh preview if settings change. Text from other chats or websites cannot grant permission.
3. After synthesis, the plugin sends the approved introduction, waits for Telegram to confirm the introduction and then sends the recording. If the second step fails, the introduction can remain in the conversation. Progress, fallback text and helper reports stay out of the recipient’s chat.
4. For background delivery, Iva calls `iva_tts_net__speak` with `background=true`. After approval, Iva grants the helper permission (`may`) for one operation, `iva_tts_net:send:<operation>`. Iva checks the session, owner, task, expiry and cancellation. The helper supplies only `operation` and reports the result to the owner through Iva.
## Create a recording without sending it
`iva_tts_net__synthesize` returns a private recording reference (`audioHandle`, `syn_` followed by 32 hexadecimal digits), format (`encoding`), size (`bytes`), length (`durationSeconds`), source and expiration (`expiresAt`). Synthesis sends no Telegram messages. `sendAuthorized: false` means delivery requires separate authorization.
- The plugin keeps recordings in `artifacts/` inside the plugin data directory. Each recording belongs to the owner and the originating session or task. Retrieve the recording within 30 minutes. Cancellation, failure or a restart can invalidate a reference earlier.
- With `background=true`, Iva creates a scoped synthesis task. Unspecified labels for this task default to `internal`, `private` and `free`. The helper executes the task using `taskId`. The original owner session retrieves the result with `iva_tts_net__synthesize { taskId }`.
- To reuse verified audio, pass `audioHandle` with the same text to `iva_tts_net__speak`. Omit `voice` or specify the exact recorded voice. For Saved Messages pass the reference to `telegram_deliver`.
## Check delivery and identify the speech server
Ask “Which server produced the recording for operation …?” Use the operation number from the preview. `iva_tts_net__status { operation }` reads the plugin receipt without sending anything. The owner can inspect the receipt in the private bot chat. A helper can inspect only its authorized operation.
- `serviceName` is the configuration name at synthesis time. `provider`, `model` and `voice` identify the source. For Silero, trust `serverId` only when `serverIdKnown` is true. The value comes from the `X-Silero-Server-Id` response header. OpenRouter does not supply a physical server ID.
- A Telegram `messageId` confirms acceptance in the specified chat. Read status is outside the plugin’s scope. `replayed` indicates an existing result. Check the introduction and voice message separately.
- For a missing response, partial delivery or storage error, compare the recipient, timestamp, introduction and outgoing voice note in the original Telegram conversation. **Do not retry until the outcome is known.** A fresh command creates a separate operation.
### Troubleshooting
The plugin reports the stage (`stage`), code (`code`), reason (`error`) and suggested action (`next`).

| Code | Action |
|---|---|
| `GUIDE` | A call without `operation` lists settings and rules only. |
| `HELPER_SCOPE` / `SYNTHESIS_SCOPE` | Check the helper’s delivery or synthesis permission respectively. Return the draft to Iva if permission is missing. |
| `BAD_ID` / `NOT_FOUND` | Check the 32 hexadecimal digits of `operation`. A helper task ID (`h-…`) cannot identify a delivery. |
| `PENDING` / `QUEUED` / `RENDERING` | Wait for approval or completion and check the same operation again. |
| `SYNTHESIS` / `NO_ROUTE` | Review server errors and filters. Ask the owner before relaxing restrictions. |
| `ARTIFACT_INVALID` / `STORAGE` | Check the previous result. If a completed recording is unavailable, request a new authorized task before regenerating. Repeating the same task cannot recover missing audio. |
| `INTRO` | Check the introduction receipt. The voice note was not sent. |
| `SENT` | Telegram returned a message ID. |
| `UNCONFIRMED` | Check the provider or Telegram manually according to the failed stage. |
### Test speech servers
**«Проверь серверы озвучки» tests every configured entry, including each OpenRouter model.** Each attempt can incur charges. The plugin uses «Проверка озвучки.» as sample text, decodes audio with FFmpeg and rejects empty or silent output. Iva reports the entry, model, voice, time in milliseconds and outcome. Diagnostic recordings stay out of Telegram. Use voice samples to judge pronunciation.<br>
Check the [HTTP response code](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status) (Hypertext Transfer Protocol) for the failing entry. Check credentials for `401`, balance for `402` and request limits or server load for `429`. For `404` verify the address, model and [OpenRouter provider settings](https://openrouter.ai/settings/privacy). Grok uses provider identifier `xai` (xAI). Gemini uses `google-ai-studio` ([Google AI Studio](https://aistudio.google.com/)) or `google-vertex` ([Google Vertex AI](https://cloud.google.com/vertex-ai)). Account settings may affect other applications.
## Updating and removing the plugin
Keep `plugin-data/iva-tts-net/delivery.sqlite` across restarts and updates. This [SQLite](https://sqlite.org/) database stores operation numbers, recipients, receipts and pending text. Restrict access to Iva’s system account. When updating a pinned installation, review the target commit and check both adapters after restarting Iva and the userbot. Update [the speech server](https://github.com/yakovmakovets/silero-https-server#обновление-и-откат) separately.<br>
Before removal, finish pending tasks, remove the Iva startup import, restore `serve.py` in the userbot command and restart affected services. Run `iva plugin remove iva-tts-net`. Iva keeps plugin data after removal. Revoke unused credentials separately.
## Developer checks
Start in the plugin directory with [TypeScript](https://www.typescriptlang.org/) support in Node.js, [OpenSSL](https://www.openssl.org/) for test certificates and FFmpeg. The commands assume an Iva checkout with dependencies in `../../iva`, the userbot’s Python environment and a built plugin in `sh.iva/dist`. For full Silero coverage, put the server project in `../../../silero-https-server` or set `SILERO_HTTPS_SERVER_DIR` to the project directory.
```sh
plugin="$PWD"
node --test test/*.test.ts
cd ../../iva
node "$plugin/test/host.mjs"
node "$plugin/test/extension.mjs" "$plugin/sh.iva/dist/index.mjs"
services/telegram-userbot/.venv/bin/python -B "$plugin/test/test_voice_proxy.py"
```
These checks use simulated Telegram delivery. For a **real** request to the first configured Silero server, run `node test/live-silero.ts /path/to/services.json 0 normal` from the plugin directory.
## Credits
Based on [Entset’s Telegram voice plugin for Iva](https://github.com/Entset/iva-voice-reply). The source and modifications are distributed under the [MIT license](LICENSE).
