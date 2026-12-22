# MemoryDock

`memorydock` provides a management console and a stdio MCP adapter for Codex,
Claude Code, Cursor, and other MCP clients. Local Mode listens on loopback
without an account. Cloud Personal Mode lets your devices connect to your
self-hosted HTTPS server using personal access tokens.

## Install and configure from GitHub

```bash
git clone https://github.com/liam61-hub/memorydock.git
cd memorydock/server
npm ci
npm pack
npm install -g ./memorydock-2.2.0.tgz
memorydock init
memorydock service install  # Windows, run once in a normal user PowerShell
```

Use the filename printed by `npm pack` if the package version changes. See
[the full installation guide](../docs/INSTALL.md) and its
[Chinese translation](../docs/INSTALL.zh-CN.md) for platform-specific MCP
configuration, upgrades, and removal.

`init` interactively collects an OpenAI-compatible embedding provider, masks
the API-key input, tests the provider, and saves the successful configuration.
For a fully local setup, select Ollama; no API key is needed.

Open the console at `http://127.0.0.1:40889/`. It lets you review agent
proposals before they become searchable, edit approved notes, organize their
hierarchy, and export the Markdown source of truth.

## Cloud Personal Mode

See the [self-hosting guide](../docs/cloud-self-hosting.md) and its
[Chinese translation](../docs/cloud-self-hosting.zh-CN.md) for Compose, HTTPS,
owner setup, and backups. Cloud Personal Mode requires Node.js 22.13.0 or later.
Create a device token in the cloud console, then bind and use a profile.

```bash
memorydock profile add cloud --url https://memory.example.com
memorydock doctor --profile cloud
memorydock mcp --profile cloud
```

`memorydock cloud import --profile cloud --dry-run` previews migration from
local Markdown. `memorydock export --profile cloud <directory>` retrieves
the canonical files from the server.

## MCP client configuration

Point an MCP client at the installed command. After the MCP connection is
established, it starts the loopback Web service in the background if needed.
On Windows the service is launched by the user-owned scheduled task installed
above, so it does not inherit an agent sandbox. The task has no automatic time
or logon trigger and allows only one running instance:

```json
{
  "command": "memorydock",
  "args": ["mcp"]
}
```

For Codex, this can be installed as `codex mcp add memorydock -- memorydock
mcp`. The adapter exposes `search_memory`, `list_memories`, `propose_memory`,
`push_memory`, and `update_memory`. `list_memories` returns approved entries in
pages of up to 100 and includes the total entry count for retrieving subsequent pages.

On Windows, point clients at `node.exe` and the absolute path to the installed
`memorydock/dist/cli.js` when a client cannot launch npm's `.cmd` shim. Use
`npm root -g` to locate that file. The full installation guide shows the
corresponding Codex, Claude Code, and Cursor configuration. Restart clients
after changing MCP configuration.

## Commands

| Command | Purpose |
| --- | --- |
| `memorydock init` | Configure and verify embeddings interactively. |
| `memorydock serve` | Start the loopback API and management console. |
| `memorydock mcp` | Run the stdio MCP adapter. |
| `memorydock service install` | Register the Windows user task for background startup. |
| `memorydock service remove` | Remove the Windows user task. |
| `memorydock doctor` | Show safe configuration and storage diagnostics. |
| `memorydock export <directory>` | Copy Markdown notes to a portable directory. |
| `memorydock rebuild-notes --yes` | Create Markdown mirrors for existing index entries. |
| `memorydock migrate-storage --from <path> --yes` | One-time pre-2.0 index migration (stop `memorydock serve` first). |
| `memorydock reembed --yes` | Rebuild vectors after an embedding-model change. |

## Data layout and configuration

All data lives under one per-user root: `~/.memorydock`
(`C:\Users\<user>\.memorydock` on Windows).

| Path | Content |
| --- | --- |
| `~/.memorydock/config.json` | Embedding provider configuration |
| `~/.memorydock/notes/` | Canonical Markdown notes (source of truth) |
| `~/.memorydock/index/` | Derived LanceDB search index (rebuildable) |
| `~/.memorydock/backups/` | Scheduled `memory-<timestamp>.tar.gz` index backups |
| `~/.memorydock/migrations/` | One-time migration records |

Note bodies are stored verbatim. The MCP tools ask agents to write structured
content in Markdown, while the console preserves older plain-text notes.

Optional overrides: `MEMORYDOCK_HOME` (data root), `MEMORYDOCK_CONFIG_PATH`,
`MEMORYDOCK_NOTES_PATH`, `MEMORYDOCK_INDEX_PATH`. All paths are absolute and
independent of the working directory. There are no legacy environment
variables in 2.x.

On Windows, the scheduled task has its own environment. If you use custom
`MEMORYDOCK_*` paths, `PORT`, `HOST`, or embedding overrides, start
`memorydock serve` yourself from an environment with the same settings.
`MEMORYDOCK_LAUNCH_MODE=off` disables
background launch; `direct` permits the older child-process launch, which can
inherit an agent sandbox. The default is `task` on Windows and `direct` on
macOS/Linux.

`EMBEDDING_BASE_URL`, `EMBEDDING_API_KEY`, `EMBEDDING_MODEL`, and
`EMBEDDING_DIM` override the saved embedding configuration.

## Pre-2.0 migration

If you used a pre-2.0 build, stop `memorydock serve`, then run:

```bash
memorydock migrate-storage --from <old-index-directory> --yes
```

The migrator snapshots the source into `~/.memorydock/backups/pre-v2-<stamp>/`,
renames the legacy LanceDB tables, regenerates Markdown notes, and writes a
migration record. It refuses to merge a source that contains both legacy and
current tables.
