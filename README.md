# Claude Code ↔ Copilot Chat Session Bridge

A VS Code remote extension that moves small tasks between **Claude Code** (on a Linux host) and the **VS Code Copilot Chat** panel (from your Windows desktop over Remote SSH).

- **`@bridge` in Copilot Chat (main UI)**: a Copilot Chat participant. `@bridge /list` lists Claude Code projects, `@bridge /project <slug>` lists that project's sessions (labelled with Claude `/branch` custom/agent names, ai-title, or the first user message — never hash ids), and `@bridge /resume` opens a project→session picker. On resume, the history is rendered in readable, collapsible pages (10 turns per page; `/history <page>` for older pages) — the entire history is also loaded as structured multi-turn messages for the model. Continue with `@bridge <question>`; it is sent to the model selected in Copilot Chat's model picker (Copilot or custom providers), and new turns are persisted. Default model context is the **opening task intent + last 10 turns** (tool outputs size-clipped); each reply starts with an estimate note. `/context` shows settings/estimate, `/context last N` changes the recent-turn count, `/context full` keeps all turns. `/handoff` (or `/handoff last N` / `/handoff full`) prefills a single handoff prompt into the native Copilot Chat input box (for Copilot's own agent/Ask mode) using the same context selection; `/file <path>` attaches a file from the remote host (or `/file list`, `/file clear`) so the next `@bridge` question can read it (size-limited by the model window; relative paths resolve against the session cwd); `/save [name]` writes a new Claude Code session from the resumed history plus the new `@bridge` turns, and **merges the native Copilot Chat conversation that followed a `/handoff`** (matched by the handoff marker in Copilot transcripts, falling back to `session-store.db` turns when the transcript lacks the handoff user message) so the handoff results are not lost. `/diagnose` tests the selected model.
- **Bridge Chat view (secondary)**: a dedicated webview in the sidebar with the same browse/history/continue flow, plus a **Save to Claude** button that writes the merged conversation to a new Claude Code session.
- **Native Copilot Chat handoff**: inside `@bridge`, `/handoff [last N|full]` prefills the native Copilot Chat input box; or use the tree inline button / command `claude2copilot.prefillChat`. It respects the session's `/context` turn limit and the `contextMaxChars` / `contextTailEntries` settings.
- **Copilot Chat → Claude Code**: browse Copilot Chat sessions, export one into `~/.claude/projects/<project>/<uuid>.jsonl` so it joins your Claude Code history and can be resumed there.

## How it works

The extension runs as a **workspace (remote) extension** on the Linux host, so all file paths are POSIX paths on that host and are shared by every Windows VS Code client connected over Remote SSH.

- Claude Code sessions: `~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl`.
- Copilot Chat sessions: `<User>/workspaceStorage/<hash>/GitHub.copilot-chat/transcripts/<sessionId>.jsonl`, merged with `<User>/globalStorage/github.copilot-chat/session-store.db` (`sessions` / `turns` tables). `<User>` is derived from the extension's `globalStorageUri` (typically `~/.vscode-server/data/User`).
- Only stable VS Code APIs are used (TreeViews, chat participant + `vscode.lm` Language Model API, commands, the built-in `workbench.action.chat.open` command). No proposed APIs.

## Development

```bash
pnpm install
pnpm build          # bundle src/extension/extension.ts -> dist/extension.js
pnpm watch          # rebuild on change
pnpm typecheck      # tsc --noEmit
pnpm test           # vitest run
pnpm vitest run test/core/claude-reader.test.ts   # single test file
```

### Try it in VS Code (Remote SSH)

1. From your Windows VS Code, connect to the Linux host and open this folder.
2. Press F5 to launch an Extension Development Host over SSH.
3. Open the **Claude ↔ Copilot** activity bar container to see the two session trees.


## Usage

### Resume a Claude Code session in Copilot Chat

1. Open Copilot Chat and type `@bridge /resume` (or `/list` then `/project <slug>` to browse as text).
2. Pick a project and a session (titles come from Claude's `/branch` custom-title / agent-name, then ai-title, then the first user message).
3. The history is shown in pages of 10 turns (`/history 2`, `/history 3`, … for older turns; long messages are clipped for display but kept in full for the model). The next message to `@bridge` goes to the model selected in Copilot Chat with the full conversation as structured context.
4. `@bridge /diagnose` sends a tiny test request to the selected model and reports the response or the exact error. Logs are in the **Claude <-> Copilot Bridge** output channel.

**Claude Code Sessions** view (grouped by Claude project):
- **Resume Claude Session in Bridge Chat** (inline icon / click): opens the session in the Bridge Chat sidebar view.
- **Preview**: opens a read-only Markdown rendering of the parsed session.

**Copilot Chat Sessions** view (grouped by workspace storage):
- **Export Copilot Session to Claude Code** (inline icon): reads the transcript (or falls back to `session-store.db` turns, flagged `db-fallback-lossy`), writes a new Claude Code JSONL under the matching project directory, and records it in the manifest.
- **Preview**: opens a read-only Markdown rendering.

Re-exporting a session that the manifest already exported overwrites the same generated file (backed up first when `backupBeforeWrite` is on) instead of creating a duplicate. Existing Claude Code session files that are not recorded in the manifest are never overwritten. Source files are always read-only, and generated files are written atomically.

Each import/export shows a summary notification and writes a report to `globalStorage/<extension>/reports/`; **Show Last Conversion Report** opens the latest one.

## Settings

| Setting | Default | Description |
|---|---|---|
| `claude2copilot.claudeProjectsDir` | `""` | Override Claude Code projects dir (default `~/.claude/projects`). |
| `claude2copilot.copilotUserDataDir` | `""` | Override VS Code User data dir on the remote host (default derived from `globalStorageUri`). |
| `claude2copilot.contextMaxChars` | `24000` | Max characters of the handoff prompt. |
| `claude2copilot.contextTailEntries` | `20` | Recent entries kept when trimming. |
| `claude2copilot.experimental.nativeWrite` | `false` | Reserved for a future experimental native Copilot transcript writer; no effect in v1. |
| `claude2copilot.backupBeforeWrite` | `true` | Back up a previously exported Claude file before overwriting it. |

## Known limitations (v1)

- In `@bridge`, the resumed session history is rendered as paged Markdown in Chat; the model receives the selected context as structured multi-turn messages, and the conversation is written back to a new Claude Code session with `/save`.
- Only the current Copilot Chat storage layout (`GitHub.copilot-chat/transcripts/*.jsonl` + `session-store.db`) is supported; legacy `chatSessions/*.jsonl` JSON-patch files are ignored.
- Linux remote host only (vscode-server); local desktop / macOS is not targeted in v1.
- The experimental native writer (route A) is not implemented in v1.
- Image/document attachments are replaced with placeholders and reported as diagnostics.
- Continuing a Claude session requires the full trimmed transcript to fit the model's context; no LLM summarization is performed.
