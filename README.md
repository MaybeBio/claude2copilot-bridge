<div align="center">

<img src="images/icon.png" width="128" alt="Claude2Copilot Bridge" />

# Claude2Copilot Bridge

**Browse and resume Claude Code sessions inside VS Code Copilot Chat with any model, then save the conversation back to Claude Code.**

[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![VS Code](https://img.shields.io/badge/VS%20Code-%5E1.150-007ACC?logo=visualstudiocode&logoColor=white)
![Node](https://img.shields.io/badge/Node-%3E%3D22-339933?logo=node.js&logoColor=white)

</div>

---

## Why this exists

Claude Code is great for complex work, but long conversations accumulate context and cost.
For **small questions inside a long session**, you often don't need the expensive model — you just need
the relevant context.

Claude2Copilot Bridge lets you:

- pick any Claude Code project and session;
- view the history as readable, paged Markdown in Copilot Chat;
- ask small questions with the **model currently selected in Copilot Chat** (Copilot or any
  third-party provider such as Gemini, DeepSeek, local models);
- optionally hand the context to Copilot's native Agent mode, or attach files from the remote host;
- save the result as a **new Claude Code session** (a branch) in the same project folder.

---

## Features

- **`@bridge` Copilot Chat participant** — browse, resume, chat, attach files, handoff, save.
- **Readable paged history** — grouped by turn, separate User/Assistant blocks, collapsible
  reasoning and tool calls.
- **Context budgeting** — default is opening task intent + last 10 turns, with an estimate note
  on every reply and `/context last N | full | default`.
- **Pure Q&A mode** — `@bridge <question>` sends one request to the selected model; no tools,
  no agent loop.
- **Native handoff** — `/handoff` prefills a handoff prompt into native Copilot Chat for Agent
  mode (file reading, terminal commands).
- **File attachments** — `/file <path>` attaches remote files, or use Copilot's `#file`
  references.
- **Save back to Claude Code** — `/save [name]` creates a new session with the original history,
  `@bridge` turns, and the native Copilot Chat conversation after a `/handoff`.
- **Reverse export** — copy Copilot Chat sessions into `~/.claude/projects` as Claude Code JSONL.
- **Works over Remote SSH** — runs as a workspace extension on the Linux host; shared state
  across all Windows clients.

---

## Usage — step by step

### 1. Prepare (once)

1. Open Copilot Chat in VS Code (connected via Remote SSH to your Linux host).
2. Select the model you want to use in the Copilot Chat model picker.
3. Verify the model works:

   ```
   @bridge /diagnose
   ```

   It should respond with `Response: OK`. If it fails, check the message or the
   **Claude <-> Copilot Bridge** output channel.

### 2. Bring a Claude Code session into Copilot Chat

4. Run:

   ```
   @bridge /resume
   ```

5. Pick the **project folder**.
6. Pick the **session** (shown by its Claude session / branch name, not a hash).
7. The most recent history page is shown (10 turns per page, grouped by User/Assistant).
   This is only a preview — it does not call the model, run tools, or modify files.

   Useful commands:

   | Command | What it does |
   |---|---|
   | `@bridge /history 2` | Show an earlier page of history |
   | `@bridge /context` | Inspect context selection and token estimate |
   | `@bridge /context last 5` | Send opening intent + last 5 turns |
   | `@bridge /context full` | Send all turns |
   | `@bridge /context default` | Restore the default (last 10 turns) |

8. Start asking small questions:

   ```
   @bridge your question here
   ```

   - Uses the model selected in step 2.
   - Pure Q&A: no tools, no agent loop, no repeated calls.
   - Each reply starts with a grey estimate: tokens, turns, skipped entries, clipped tool output.
     If it is too large, reduce with `@bridge /context last N`.

9. Continue with as many `@bridge <question>` turns as needed. New turns are stored in the
   extension's `continuations/<sessionId>.json` and never modify the original Claude file.

### 3. Attach files to the conversation

To let the model read a script or other file from the remote host:

```
@bridge /file /absolute/path/to/script.py
```

- Relative paths resolve against the session's `cwd`.
- Add multiple files with repeated `/file` commands.
- `/file list` shows attachments; `/file clear` removes them.
- Attached content is included in the next question within the model's context budget
  (clipping is reported in the reply note).
- `#file` references in Copilot Chat are also read automatically.

### 4. Let native Copilot Agent read files or run commands

`/handoff` creates a one-time handoff prompt and prefills it into native Copilot Chat:

1. With the session open, run one of:

   ```
   @bridge /handoff
   @bridge /handoff last 5
   @bridge /handoff full
   ```

   - `/handoff` uses the session's current `/context` setting.
   - `/handoff last N` and `/handoff full` apply only to this handoff.
   - The prompt starts with `[claude2copilot handoff]` and is **not sent automatically**.

2. Switch to the native Copilot Chat input box, select your model and **Ask** or **Agent** mode.
3. Append your question to the end of the prefilled prompt and send once.
   - Agent mode can read files and run terminal commands itself.
   - If the reply says `context-truncated-hard`, use `/handoff last 3` and regenerate.
   - `entry-truncated` means some tool outputs were shortened in the prompt; use `/file` or
     Agent mode if you need the full content.

### 5. Save the result back to Claude Code

10. When done, run:

    ```
    @bridge /save small-task-result
    ```

    - Provide a name after `/save`; without one it defaults to `<original title> (Copilot)`.
    - `/save` writes a new Claude session in the **same project folder** as the original.
    - It includes the original Claude history, `@bridge` turns, and any native Copilot Chat
      conversation that followed `/handoff` (matched by marker in Copilot transcripts, with
      `session-store.db` fallback).

11. The reply shows the session name, new session ID and file path.

12. Resume in Claude Code:

    ```
    claude --resume <new-session-id>
    ```

    The original session remains unchanged; the saved session is a branch you can continue.

### 6. Reverse export — Copilot Chat to Claude Code

Open the **Claude <-> Copilot** activity bar view → **Copilot Chat Sessions** → click the export
icon on a session. It writes a new Claude Code JSONL under the matching project directory.
The original Copilot session stays untouched.

---

## Commands at a glance

| Command | Purpose |
|---|---|
| `@bridge /resume` | Pick a project and session to resume |
| `@bridge /list` | List Claude Code projects |
| `@bridge /project <slug>` | List sessions in a project |
| `@bridge /open <sessionId>` | Open a session by ID |
| `@bridge /history <page>` | Show an earlier history page |
| `@bridge /context [last N \| full \| default]` | View or change context selection |
| `@bridge /file <path>` / `list` / `clear` | Attach remote files to the session |
| `@bridge /handoff [last N \| full]` | Prefill handoff prompt into native Copilot Chat |
| `@bridge /save [name]` | Save as a new Claude Code session |
| `@bridge /diagnose` | Test the currently selected model |

---

## Settings

| Setting | Default | Description |
|---|---|---|
| `claude2copilot.claudeProjectsDir` | `""` | Override `~/.claude/projects` |
| `claude2copilot.copilotUserDataDir` | `""` | Override VS Code User data directory on the remote host |
| `claude2copilot.contextMaxChars` | `24000` | Max characters of the handoff prompt |
| `claude2copilot.contextTailEntries` | `20` | Tail entries kept when trimming the handoff prompt |
| `claude2copilot.backupBeforeWrite` | `true` | Back up an exported Claude file before overwriting |

---

## How it works

- Runs as a **workspace (remote) extension** on the Linux host.
- Claude Code sessions: `~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl`.
- Copilot Chat sessions: `<User>/workspaceStorage/<hash>/GitHub.copilot-chat/transcripts/<id>.jsonl`
  merged with `<User>/globalStorage/github.copilot-chat/session-store.db`.
- Uses only stable VS Code APIs (TreeViews, chat participant, `vscode.lm`, built-in commands).
- Source sessions are read-only; writes use atomic file replacement and optional backups.

---

## Development

```bash
pnpm install
pnpm build          # bundle to dist/extension.js
pnpm watch          # rebuild on change
pnpm typecheck
pnpm test           # vitest
```

Press **F5** in VS Code over Remote SSH to launch the Extension Development Host.

---

## Limitations

- Linux remote host (vscode-server) is the primary target.
- `@bridge` does not execute tools or run an agent loop; use `/handoff` for native Agent mode.
- Only the current Copilot Chat storage layout (`transcripts/*.jsonl` + `session-store.db`) is read.
- Image/document attachments in Claude history are replaced with placeholders and reported as diagnostics.
- Experimental native Copilot transcript writer is not implemented.

---

## License

[MIT](LICENSE)
