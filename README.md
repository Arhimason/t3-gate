# T3 Gate

Start a [T3 Code](https://github.com/pingdotgg/t3code) task over HTTP, chat with an agent in Telegram or VK, or connect a group to an existing T3 thread.

Gate checks client permissions, talks to T3 Server over RPC, and stores session state in SQLite. Each messaging adapter runs as a separate process and uses long polling. Gate and the bots can run on a single Linux machine with outbound connections only. Sharing sites and files by URL requires a separate viewer that recipients can reach.

## Choose how to connect

| Goal | Where to start |
| --- | --- |
| Start a task from a script or CI job | [Spawn API](gate/docs/spawn-api.md) |
| Notify the owner privately from Gate, Telegram, VK or Forge | [notify_owner](gate/docs/owner-notifications.md) |
| Send a self-contained HTML report to Telegram or VK as a PNG | [send_message](gate/docs/session-artifacts.md#html-как-изображение) |
| Share a temporary site or file and update it at the same URL | [Web publications](gate/docs/web-publications.md) |
| Exchange messages and files across multiple turns | [Session API](gate/docs/session-api.md) and [file transfers](gate/docs/session-artifacts.md) |
| Chat with an agent through a Telegram bot | [Telegram quickstart](#telegram-quickstart) |
| Chat via a VK community or attach a VK conversation | [VK setup](adapters/vk/README.md) |
| Invite others into an existing T3 thread | [Group sharing](#share-an-existing-thread) |

The linked API and adapter guides are in Russian.

## Build

Gate and both adapters require Node.js 24.18.1 or later. To run Gate, you also need a running T3 Server with a configured provider and a registered project.

Gate builds against the `contracts`, `shared`, and Effect packages in a T3 Code checkout. The [tested revision](https://github.com/pingdotgg/t3code/tree/fad28598f2ed3a3c0dad091119294a22e7928e31) specifies Node.js 26.14.0 and pnpm 12.26.0 for the T3 checkout. Rebuild Gate and check compatibility whenever you switch T3 versions.

Run all commands from the root of this repository. If you already have a compatible checkout with dependencies installed at `../t3code`, skip the first block. For a checkout elsewhere, set `T3_CLIENT_SOURCE` to its absolute path.

```bash
git clone https://github.com/pingdotgg/t3code.git ../t3code
git -C ../t3code checkout fad28598f2ed3a3c0dad091119294a22e7928e31
(cd ../t3code && pnpm install --frozen-lockfile)
```

```bash
npm --prefix gate ci
npm --prefix gate run build
```

The build produces a standalone Node.js executable at `gate/dist/gate.mjs`. For HTTP-only deployments, continue with the [Spawn API](gate/docs/spawn-api.md) or [Session API](gate/docs/session-api.md).

## Telegram quickstart

This setup creates a new T3 thread when you first message the bot. The adapter supports text, files, media albums, and optional [speech recognition](adapters/telegram/README.md#распознавание-речи) for voice and video notes.

### 1. Create a bot and an access key

Create a bot with [BotFather](https://t.me/BotFather). Use a dedicated bot with no webhook and no other process calling `getUpdates`.

```bash
umask 077
mkdir -p local/gate local/telegram
cp adapters/telegram/gate.example.yaml local/gate/config.yaml
cp adapters/telegram/config.example.json local/telegram/config.json
node gate/dist/gate.mjs keygen local/gate/telegram-grant.key
cp local/gate/telegram-grant.key local/telegram/grant.key
```

### 2. Configure Gate and the adapter

| File | What to set |
| --- | --- |
| `local/gate/config.yaml` | Set `t3.origin` to your T3 Server URL and `profiles.telegram.workspace` to the absolute path of a project registered in T3. |
| `local/telegram/config.json` | For a private chat, replace both occurrences of `123456789` in `routes` with your numeric Telegram user ID. |
| `local/telegram/bot.key` | Create this file with permissions `0600` and paste only the bot token from BotFather. |

Each configuration file resolves relative paths from its own directory. Git ignores `local/`, which holds credentials, configuration, and runtime state.

Set `ownerId` in the adapter configuration to your numeric Telegram ID to label senders in private chats. In shared groups, the adapter also checks that this ID belongs to the group creator. Gate puts the [sender header](gate/docs/adapters.md#автор-сообщения) above the message content. The label grants no extra permissions.

### 3. Authorize Gate to use T3

Run the T3 CLI in the same environment as T3 Server. This example grants Gate permission to read and operate threads for 24 hours. Repeat the command to renew the session before it expires.

```bash
umask 077
t3 auth session issue --token-only --ttl 24h \
  --scope orchestration:read --scope orchestration:operate > local/gate/session.key
```

### 4. Register the Gate MCP server

In T3's MCP settings, add a stdio server named `gate`. Leave it disabled by default. Gate enables it for the relevant thread. Your provider must pass `T3CODE_THREAD_ID` to the MCP process.

| Field | Value |
| --- | --- |
| Command | Absolute path returned by `command -v node` |
| Argument 1 | Absolute path to `gate/dist/gate.mjs` |
| Argument 2 | `mcp` |
| Argument 3 | Absolute path to `local/gate/state/gate-agent.sock` |

### 5. Start both processes

In the first terminal, validate the configuration, check the T3 connection, and start Gate.

```bash
node gate/dist/gate.mjs check local/gate/config.yaml
node gate/dist/gate.mjs doctor local/gate/config.yaml
node gate/dist/gate.mjs serve local/gate/config.yaml
```

In a second terminal, start the adapter from the repository root.

```bash
node adapters/telegram/main.mjs local/telegram/config.json
```

Send the bot a message, then look for the new thread in T3. Telegram shows a typing indicator while the agent is working. Send `/status` in Telegram to check the session.

## Share an existing thread

**Invite only people you trust.** Every group member can ask the agent to act with the thread's permissions, including reading project files and sharing them with the group. Group members see the typing indicator even for turns started directly in T3. Gate does not automatically forward thread history or ordinary T3 replies. The agent chooses which messages and files to publish through the adapter’s tools.

Follow the [group setup guide](adapters/telegram/sharing.md) to register the additional `telegram` MCP server, set `ownerId`, and configure the `t3-tg` CLI. Use `t3-tg share` to select an idle thread and create a private group, or `t3-tg attach` to connect an existing group. Only automatic group creation and the account check require a personal Telegram account through Telethon.

For VK, `t3-vk share` uses the configured owner session to create a conversation and make the bot an administrator. To connect an existing conversation without changing the bot's permissions, use `t3-vk chats` and `t3-vk attach` as described in the [VK guide](adapters/vk/README.md#подключение-беседы).

## Share a report or an interactive site

Use `send_message` to send text and up to ten attachments in one call. Choose how recipients should see the result.

| Result | Attachment | Requirements |
| --- | --- | --- |
| Original file | `{"path":"out/report.pdf"}` | Session file transfers |
| PNG preview in chat | `{"path":"out/chart.html","render":"png"}` | [Chromium and Playwright Core](gate/docs/session-artifacts.md#html-как-изображение) on the Gate host |
| Interactive site at a temporary URL | `{"path":"out/site","publish":{"expiresInDays":7}}` | [T3 Artifacts](https://github.com/Arhimason/t3-artifacts) and a [publisher profile](gate/docs/web-publications.md#настройка-gate) |

Paths are relative to the thread workspace. For a site, use a dedicated directory with an `index.html` at its root. Anyone with the URL can open it. Use `manage_artifact` to update the site at the same URL, extend its lifetime or revoke access. To send a private report, configure [owner notifications](gate/docs/owner-notifications.md) and use `notify_owner`.

The [Telegram](adapters/telegram/README.md#telegram-mini-app-для-артефактов) and [VK](adapters/vk/README.md#артефакты-в-vk-mini-apps) adapters can add a Mini App button to a published link. Configure the viewer URL on each platform and the matching link prefix in the adapter. The original link stays in the message for clients that cannot open the Mini App.

## Delivery and owner review

Gate rejects messages to archived and deleted threads. By default it also rejects messages to settled and snoozed threads. Rejected messages stay out of the queue when the thread becomes active again. Telegram and VK explain the refusal in the conversation.

Use `t3-tg policy THREAD_ID` or `t3-vk policy THREAD_ID` to inspect an existing binding. Add `--settled allow` or `--snoozed allow` to opt in for that binding. Use `deny` to disable either option. Both flags also work when creating a binding with `share` or `attach`. See the [session policy](gate/docs/session-api.md#правила-доставки) for profile defaults and delivery receipts.

The Gate, Telegram and VK MCP servers let the agent suspend and resume inbound messages. The independent `request_attention` tool adds the T3 tag `gate:attention`. Gate skips its own automatic settlement while the tag is present. Manual settlement and T3's own timer still work. To use attention tools with a one-shot task, [register Gate MCP](#4-register-the-gate-mcp-server) in its project and enable [`attentionMcp`](gate/docs/spawn-api.md#запрос-внимания) in the spawn profile.

## Repository layout

- [gate/](gate/) contains the server, SDK, [architecture notes](gate/docs/architecture.md), and protocol tests.
- [adapters/telegram/](adapters/telegram/) contains the [bot](adapters/telegram/README.md) and group management CLI. The adapter communicates with Gate through its API.
- [adapters/vk/](adapters/vk/) contains the VK community bot, MCP server, and CLI.
- [adapters/shared/](adapters/shared/) contains the Gate client and shared messaging utilities. Keep it alongside the adapter directory when deploying.

To build another adapter, see the [adapter API and MCP example](gate/docs/adapters.md). For existing Telegram installations, follow the [migration guide](adapters/telegram/sharing.md#миграция-привязок) before restarting Gate.

## Tests

The tests use temporary databases and simulated Telegram and VK APIs. Gate tests require OpenSSL and Python 3. Install `ffmpeg` and `ffprobe` to test speech processing.

```bash
npm --prefix gate test
TEST_GATE=1 npm --prefix adapters/telegram test
TEST_GATE=1 npm --prefix adapters/vk test
npm --prefix gate run test:standalone
npm --prefix gate run test:integration
```

To include the publication test, install dependencies in a sibling `../t3-artifacts` checkout and run `GATE_TEST_PUBLISHER=1 npm --prefix gate test`. The test uses a temporary store on loopback.

The integration test starts an isolated T3 Server with the Replay provider. Set `T3_SOURCE` to use a different checkout. To test a release build, point `T3_TEST_BINARY` at its standalone server executable. The test loads the checkout's Replay script into a temporary T3 home.
