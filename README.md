# T3 Gate

Start a [T3 Code](https://github.com/pingdotgg/t3code) task over HTTP, chat with an agent in Telegram, or connect a private Telegram group to an existing T3 thread.

Gate checks client permissions, talks to T3 Server over RPC, and stores session state in SQLite. The Telegram adapter runs as a separate process and uses long polling. You can run both on one Linux machine without exposing a port to the internet.

## Choose how to connect

| Goal | Where to start |
| --- | --- |
| Start a task from a script or CI job | [Spawn API](gate/docs/spawn-api.md) |
| Exchange messages and files across multiple turns | [Session API](gate/docs/session-api.md) and [file transfers](gate/docs/session-artifacts.md) |
| Chat with an agent through a Telegram bot | [Telegram quickstart](#telegram-quickstart) |
| Invite others into an existing T3 thread | [Group sharing](#share-an-existing-thread) |

The linked API and adapter guides are in Russian.

## Build

Gate and the Telegram adapter require Node.js 24.18.1 or later. To run Gate, you also need a running T3 Server with a configured provider and a registered project.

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

**Invite only people you trust.** Every group member can ask the agent to act with the thread's permissions, including reading project files and sharing them with the group. Group members see the typing indicator even for turns started directly in T3. Gate does not automatically forward thread history or ordinary T3 replies. The agent chooses which messages and files to publish through Telegram tools.

Follow the [group setup guide](adapters/telegram/sharing.md) to register the additional `telegram` MCP server, set `ownerId`, and configure the `t3-tg` CLI. Use `t3-tg share` to select an idle thread and create a private group, or `t3-tg attach` to connect an existing group. Only automatic group creation and the account check require a personal Telegram account through Telethon.

## Repository layout

- [gate/](gate/) contains the server, SDK, [architecture notes](gate/docs/architecture.md), and protocol tests.
- [adapters/telegram/](adapters/telegram/) contains the [bot](adapters/telegram/README.md) and group management CLI. The adapter communicates with Gate through its API.

To build another adapter, see the [adapter API and MCP example](gate/docs/adapters.md). For existing Telegram installations, follow the [migration guide](adapters/telegram/sharing.md#миграция-привязок) before restarting Gate.

## Tests

The tests use temporary databases and a simulated Telegram bot. Gate tests require OpenSSL and Python 3. Install `ffmpeg` and `ffprobe` to test speech processing.

```bash
npm --prefix gate test
TEST_GATE=1 npm --prefix adapters/telegram test
npm --prefix gate run test:standalone
npm --prefix gate run test:integration
```

The integration test starts an isolated T3 Server with the Replay provider. Set `T3_SOURCE` to use a different checkout for that server.
