# pi-subagents

A [pi](https://github.com/earendil-works/pi) extension that delegates tasks to isolated pi child processes via a `subagent` tool.

Inspired by [amosblomqvist/pi-subagents](https://github.com/amosblomqvist/pi-subagents).

## Key differences from upstream

| Concern | Upstream | This extension |
|---------|----------|----------------|
| Agent location | `./agents/` next to `index.ts` | Workspace/user defaults or `agents.paths` from `~/.pi/agent/settings.json` |
| Custom tool resolution | Hard-coded `CUSTOM_TOOL_EXTENSIONS` paths | None — child pi processes inherit globally registered extensions |
| Child process isolation | `--no-extensions` + explicit `--extension` per tool | Inherits all extensions; `--tools` allowlist controls LLM access |
| Package | Single `index.ts` (jiti) | pnpm TypeScript package, compiled to `dist/index.js` |

## Setup

### 1. Build

```bash
pnpm install
pnpm build
```

### 2. Register the extension

Add to `~/.pi/agent/settings.json`:

```json
{
  "extensions": [
    "C:/Projects/springcomp/pi/pi-subagents/dist/index.js"
  ]
}
```

Or run once with the flag:

```bash
pi -e C:/Projects/springcomp/pi/pi-subagents/dist/index.js
```

### 3. Place agent definitions

Agent definitions are loaded at extension startup.

Without `agents.paths`, agent definitions load from these directories, in order:

```
<workspace>/.pi/agents/
~/.pi/agent/agents/
```

Workspace agents therefore override user agents with the same `name`.

You can replace these defaults in `~/.pi/agent/settings.json`:

```json
{
  "agents": {
    "paths": [
      ".pi/agents",
      "~/.pi/agent/agents"
    ]
  }
}
```

`agents.paths` is an ordered list of directories containing `.md` files. Relative paths resolve from workspace root; `~` and absolute paths are supported. Specifying the list replaces defaults, including with an empty list. Duplicate agent names use first definition. Missing or unreadable paths are silently skipped.

Frontmatter fields:

| Field | Required | Description |
|-------|----------|-------------|
| `name` | ✓ | Unique agent name used in `{ "agent": "name" }` calls |
| `description` | | Short description shown in tool docs |
| `tools` | | Comma-separated tool names (builtin + extension) |
| `model` | | Model identifier (default: `anthropic/claude-sonnet-4-6`) |
| `thinking` | | `off` / `low` / `medium` / `high` (default: `medium`) |
| `subagent_agents` | | If `subagent` is in tools, restrict which agents it may spawn |

The markdown body becomes the agent's system prompt.

### 4. Ensure required tools are registered

This extension does **not** ship or hard-code paths to custom tools. Any non-builtin tool listed in an agent's `tools` frontmatter field (e.g. `web_search`, `web_fetch`, `safe_bash`) must be registered globally in pi before subagents are used. Child pi processes inherit all globally registered extensions.

Built-in tools (`read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`) work without any extra setup.

## Usage

One agent, one task:
```json
{ "agent": "scout", "task": "Find all auth-related files under src/" }
```

Fan out to parallel agents by emitting multiple `subagent` calls in the same assistant turn:
```json
[
  { "agent": "scout", "task": "Map the auth flow in src/" },
  { "agent": "researcher", "task": "Research OAuth2 PKCE best practices" }
]
```

## UI

`ctrl+o` toggles expand/collapse:

| View | Call header | Result block |
|------|-------------|--------------|
| **Collapsed** | `subagent <agent> <60-char preview>` | Status icon, tool log (▸ running / muted done), last message, usage |
| **Expanded** | Full streaming task body | Everything above + full final output rendered as Markdown |

Nested subagents (e.g. worker → scout) render inline, indented under the dispatching tool row.

## Config

Optional `config.json` next to `dist/index.js` (or `src/index.ts`):

```json
{ "maxConcurrency": 4 }
```

Caps simultaneous child pi processes per parent process. Nested processes have their own independent semaphore.

## Structure

```
pi-subagents/
├── src/
│   └── index.ts        # Extension source
├── dist/               # Compiled output (register this)
│   └── index.js
├── package.json
├── tsconfig.json
└── README.md
```
