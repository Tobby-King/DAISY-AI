# DAISY AI

A local AI coding assistant that runs entirely on your machine through [Ollama](https://ollama.com).
No cloud, no accounts, no API keys.

DAISY ships as two front ends over one shared core:

- a **command-line tool** (`daisy`)
- a **VS Code extension** (`DAISY AI`)

Both use the same agent, tools, permission rules and Git helpers in `src/core/`.

## What it does

DAISY inspects your project, reads only the files it needs, and either explains the code or
changes it — asking for approval every time it writes a file, deletes one, runs a command or
commits.

- Narrates every run step by step: what it is about to do, why, and how each step turned out
- Detects the project type, scripts and Git status
- Lists files, searches contents, finds where a symbol is declared, reads the relevant files
- Explains code and produces numbered implementation plans
- Generates patches and edits files **after approval**
- Deletes and renames files **after approval**, and can undo its own changes
- Runs approved terminal commands and tests, and commits when you ask it to
- Reads approved public documentation, images, PDFs and Word files; creates PDF/DOCX reports
- Connects to project-configured MCP servers after reviewing the server command
- Loads repository conventions from `DAISY.md` and reusable workflows from `.daisy/commands/*.md`
- Tracks multi-step work, compacts old context, and can run approved commands in the background
- Shows Git status and diffs, and summarises what changed
- Suggests inline ghost-text completions as you type (optional, off by default)

Two modes:

| Mode | Can do | Cannot do |
| --- | --- | --- |
| **Plan** | list, read, search, find symbols, `git status`, `git diff`, explain, plan | write, patch, delete, rename, run commands, commit |
| **Build** | everything in Plan, plus write, patch, delete, rename, run and commit — each needing approval | push to a remote |

## Project configuration

Put repository conventions in `DAISY.md` at the workspace root. DAISY includes the bounded text
in every prompt, below its safety and mode rules. Reusable commands live in
`.daisy/commands/name.md`; invoke one as `/name arguments`. `$ARGUMENTS` expands to the complete
argument string and `$1` through `$9` expand individual words.

MCP servers use the standard client protocol and are configured in `.daisy/mcp.json`:

```json
{
  "mcpServers": {
    "example": {
      "command": "node",
      "args": ["tools/example-mcp-server.js"],
      "env": {}
    }
  }
}
```

Because project files are not automatically trusted, DAISY shows and approves the exact server
command before every connection. In Plan mode, it only calls tools whose MCP annotations mark
them read-only.

Optional `.daisy/hooks.json` hooks run approved direct-process commands before or after matching
tools. Hooks are disabled by default and a failed `beforeTool` hook blocks the tool:

```json
{
  "beforeTool": [{ "match": "apply_patch", "command": "npm run lint" }],
  "afterTool": [{ "match": "write_file", "command": "npm test" }]
}
```

Command allow and deny rules are user settings (`daisy.commandAllowlist` and
`daisy.commandDenylist`) or the CLI environment variables `DAISY_COMMAND_ALLOWLIST` and
`DAISY_COMMAND_DENYLIST`. Rules match exact commands or argument-boundary prefixes; a trailing
`*` is accepted and deny rules always win. Dangerous command forms remain blocked regardless.

Subagents are opt-in (`daisy.enableSubagents`) and read-only. At most three isolated workers can
investigate independent questions concurrently. Keep the default off on memory-constrained
machines: parallel local inference can exhaust VRAM even though the feature is bounded.

### Step-by-step narration

Every run is reported as a numbered list of steps as it happens, in the terminal and in the
VS Code panel. Each step is announced when it starts and updated with its outcome and duration
when it finishes:

```text
▸ 1. Inspect the project — reading configuration and file list
  ✓ daisy-ai · TypeScript / Node.js · 41 file(s) · 3 uncommitted changes on main

▸ 2. Find the files this touches
  ✓ src/core/tools.ts, src/core/permissions.ts (index, 41 files, semantic) · 0.6s

▸ 3. Read 2 relevant file(s)
  ✓ src/core/tools.ts, src/core/permissions.ts

▸ 4. Ask qwen2.5-coder:7b — 8 tool action(s) left
  ✓ 412 characters · 21.4s

▸ 5. Edit src/core/tools.ts — add the missing guard
  ✓ Updated src/core/tools.ts (642 lines). · 4.1s

▸ 6. Run npm test — check nothing broke
  ✓ exit code 0 · 12.7s

Completed · 3 tool action(s) · 1 file(s) changed · 1 command(s) passed · 58.2s
```

## Requirements

Designed for an Apple Silicon Mac with 16 GB RAM; works anywhere Node and Ollama run.

### 1. Install Node.js 20 or later

Download the LTS installer from <https://nodejs.org/en/download>, or with Homebrew:

```bash
brew install node
```

Check it:

```bash
node -v   # v20.x or newer
```

### 2. Install Ollama

Download from <https://ollama.com/download>, or:

```bash
brew install ollama
```

Start the server (the desktop app does this for you):

```bash
ollama serve
```

### 3. Download models

DAISY reads whatever you have installed and never assumes a model name. Recommended on 16 GB:

```bash
ollama pull qwen2.5-coder:7b      # coding and planning: the model that drives the tools
ollama pull qwen2.5-coder:1.5b    # optional: fast enough for inline suggestions
ollama pull nomic-embed-text      # optional: semantic search in the code index
```

Any installed model works — `daisy models` lists them and marks the suggested picks.
Do **not** reach for a reasoning-style model here; see [Choosing models](#choosing-models).

## Install

```bash
npm install
npm run build
npm test
npm link
daisy models
daisy
```

`npm link` puts the `daisy` command on your `PATH`.

Point DAISY at a different Ollama server with the `OLLAMA_HOST` environment variable:

```bash
OLLAMA_HOST=http://192.168.1.20:11434 daisy status
```

Set `DAISY_DEBUG=1` to print each raw model reply — useful when a model's tool calls are
not being understood:

```bash
DAISY_DEBUG=1 daisy run "Fix the failing test"
```

### Choosing models

Not every model can drive DAISY's tools. Tested on this project:

| Model | Investigates with tools | Notes |
| --- | --- | --- |
| `qwen2.5-coder:7b` | yes | searches, reads, patches correctly — good default for both modes |
| `deepseek-r1:7b` | **no** | ignores tool calls and answers from memory, inventing APIs that do not exist |

Reasoning-style models (`r1`, and anything marketed as a "thinking" model) are trained to
deliberate, not to follow a strict output protocol. DAISY therefore prefers an instruct or coder
model for plan mode and warns you if you pick a reasoning-style one. This is a deliberate
departure from "DeepSeek for planning": on a 7B model, following the tool protocol matters more
than reasoning ability, because a model that will not read your files answers confidently and
wrongly.

### Keeping Ollama running

`ollama serve` run by hand does not survive a reboot. To start it automatically, create
`~/Library/LaunchAgents/com.ollama.server.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.ollama.server</string>
  <key>ProgramArguments</key>
  <array><string>/Users/YOU/.local/bin/ollama</string><string>serve</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict>
</plist>
```

Then `launchctl load ~/Library/LaunchAgents/com.ollama.server.plist`. Or just install the Ollama
desktop app, which does this for you.

### Working with small local models

A 7B model on an M1 takes roughly 60–90 seconds per turn, so a multi-step build task runs for
several minutes. DAISY compensates for small models in several ways:

- It pre-reads the files most relevant to your request before the first model turn, so answers
  are grounded even when a model never calls a tool on its own.
- Its tool-call parser accepts the malformed JSON these models emit in practice: arguments
  flattened to the top level, raw newlines inside strings, unescaped quotes, missing closing fences,
  and common argument aliases (`file_path`, `cmd`, `code`, `to`, `msg`).
- A reply may carry up to three tool calls, so reading three files costs one model turn instead
  of three. They share the same action budget, so batching buys speed, not extra actions.
- It replays a command it already ran in the same request when nothing has changed on disk.
- It stops after three identical tool failures instead of burning the whole action budget.

Being specific helps a lot: name the file and the change you want.

## The code index

DAISY can build a cached index of your project — declared symbols plus term frequencies — and
rank files with BM25 instead of re-scanning the workspace on every request. It makes retrieval
sharper on large repositories and powers the `find_symbol` tool.

```bash
daisy index                              # lexical index
daisy index --embed nomic-embed-text     # adds semantic search
daisy index --auto-embed                 # uses an installed embedding model if there is one
daisy index --clear
```

In VS Code: **DAISY: Build Code Index**, or the **Index** button in the panel.

The index is incremental — files whose size and modification time are unchanged keep their
entry, so a refresh after editing a few files is fast. It never indexes credential files,
binaries or ignored directories. Without an index DAISY falls back to its live
filename-and-content scan, so nothing depends on you building one.

## Undo

Every change DAISY makes is journaled with the content before and after, so it can be reversed:

```bash
daisy undo        # undo the last change
daisy undo 3      # undo the last three
```

In VS Code: **DAISY: Undo Last Change**, or the **Undo** button in the panel.

A change is only reversed when the file on disk still holds exactly what DAISY wrote. If you have
edited it since, DAISY refuses and tells you, rather than discarding your work. Changes larger
than 512 KB are recorded as not reversible.

## CLI commands

| Command | What it does |
| --- | --- |
| `daisy` | Interactive session (starts in Plan mode, restores your last conversation) |
| `daisy ask "Explain this project"` | One read-only question |
| `daisy plan "Add authentication"` | Implementation plan, no changes |
| `daisy run "Fix the TypeScript errors"` | Build mode; asks before every edit, command and commit |
| `daisy undo [n]` | Undo DAISY's last n changes |
| `daisy index` | Build the code index |
| `daisy models` | List installed Ollama models |
| `daisy status` | Workspace, Ollama, index, undo and Git status |
| `daisy diff` | Show the current Git diff |

`ask`, `plan` and `run` accept `-m, --model <name>` to override the model for that run; `run`
also accepts `--mode plan|build`. One-shot commands are self-contained: they neither inherit nor
overwrite the conversation an interactive session is keeping.

Inside the interactive session:

```text
/mode plan|build   switch agent mode
/model             choose the model for the current mode
/status            project, index and Git status
/diff              show the Git diff
/index [model]     build the code index, optionally with an embedding model
/undo [n]          undo DAISY's last n changes
/clear             clear conversation history, here and on disk
/exit              quit
```

Every change is shown as a diff before it is written:

```text
File: src/auth.ts
Action: update
Reason: add input validation

- export function login(user) {
+ export function login(user: User) {
+   if (!user?.email) throw new Error('email is required');

? Apply this update?
  ❯ No, skip this
    Yes, once
    Yes, and every change for the rest of this session
```

"Yes, and every change for the rest of this session" lasts until the process exits. It is never
written to disk, so the next session asks again.

Run `daisy` from the directory you want it to work in — that directory is the workspace, and
DAISY cannot read or write outside it.

## VS Code extension

### Run it from source

1. Open this folder in VS Code.
2. Press <kbd>F5</kbd>.
3. A new **Extension Development Host** window opens.
4. Open a project folder in that window.
5. Run **DAISY: Open Chat** from the Command Palette (<kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd>).

### Package it

```bash
npm run build
npm run package:extension    # produces daisy-ai-0.1.0.vsix
code --install-extension daisy-ai-0.1.0.vsix
```

### Commands

| Command | Mode |
| --- | --- |
| DAISY: Open Chat | — |
| DAISY: Explain Selected Code | Plan |
| DAISY: Fix Selected Code | Build |
| DAISY: Refactor Selected Code | Build |
| DAISY: Generate Tests | Build |
| DAISY: Explain Current File | Plan |
| DAISY: Plan Project Change | Plan |
| DAISY: Show Git Diff | — |
| DAISY: Undo Last Change | — |
| DAISY: Build Code Index | — |
| DAISY: Code Index Status | — |
| DAISY: Toggle Inline Suggestions | — |
| DAISY: Clear Conversation | — |
| DAISY: Select Model | — |
| DAISY: Check Ollama Connection | — |

Selection commands use the highlighted text; with no selection they use the whole file.
Proposed edits open in VS Code's built-in diff view and are only written after you click **Apply**
(or **Always in this session**). Approved commands run as a captured workspace process. DAISY
reports the exit code and bounded output, and stopping the request terminates the process group.

### The chat panel

- Steps appear live as DAISY works, and each one updates in place when it finishes.
- Answers are rendered as markdown: headings, lists, inline code, and code blocks with a copy button.
- Type `@` to attach a file from the project; an attached file is always read, whatever the ranker thought.
- The transcript survives closing and reopening the panel. **Clear** wipes it here and on disk.
- In a multi-root workspace a folder picker appears; DAISY otherwise follows the active editor.
- Everything is built from text nodes — the panel never assigns HTML, so a model cannot inject markup.

### Inline suggestions

DAISY can suggest ghost text as you type, using a fill-in-the-middle capable coder model through
Ollama. It is **off by default**: a 7B model takes a second or two per suggestion, which is slower
than you type. Turn it on with **DAISY: Toggle Inline Suggestions** or the status-bar item, and
point `daisy.completionModel` at something small (`qwen2.5-coder:1.5b` is a good choice).

Requests are debounced, cached, and cancelled the moment you type again.

### Settings

| Setting | Default |
| --- | --- |
| `daisy.ollamaHost` | `http://localhost:11434` |
| `daisy.defaultCodingModel` | *(auto-detected)* |
| `daisy.defaultReasoningModel` | *(auto-detected)* |
| `daisy.maxToolActions` | `8` |
| `daisy.contextTokens` | `16384` |
| `daisy.keepAlive` | `30m` |
| `daisy.useCodeIndex` | `true` |
| `daisy.embeddingModel` | *(empty — lexical index only)* |
| `daisy.inlineCompletions` | `false` |
| `daisy.completionModel` | *(auto-detected)* |

`daisy.contextTokens` matters most. Ollama sizes the context from available VRAM
(`OLLAMA_CONTEXT_LENGTH — default: 4k/32k/256k based on VRAM`), and on a 16 GB Mac that means
**4096 tokens — smaller than DAISY's prompt**. Measured directly: a 6000-token request was
processed as only 2050 tokens, the discarded part starting with the system prompt that defines
the tools and the security rules. `qwen2.5-coder:7b` itself supports 32768.

DAISY therefore requests the window explicitly. 16384 covers a full 8-action run, which reaches
roughly 16.5k tokens; it loads at about 5.5 GB on a 16 GB M1. Lower it if you run out of memory —
DAISY also trims its own conversation to fit, so a smaller window costs history, not correctness.
The CLI reads `DAISY_CONTEXT_TOKENS` and `DAISY_KEEP_ALIVE`.

## Where DAISY keeps its own state

Sessions, undo journals and index caches live in `~/.daisy/` (override with `DAISY_STATE_DIR`),
keyed per workspace — never inside your project, so nothing DAISY records can be committed by
accident. Deleting that directory loses history and the index, nothing else.

## Security limitations

DAISY is deliberately restricted:

- Works only inside the open workspace; absolute paths and `../` traversal are rejected, and
  symlinks that resolve outside it are refused.
- Never reads `.env` files, keys, certificates or other credential files, and hides them from
  Git status and diff output.
- Skips `node_modules`, `.git`, `dist`, `build`, `coverage`, `.next`, `.cache`, lockfiles and binaries.
- **Approval is required before every write, delete, rename, command and commit, and cannot be
  configured off.** Answering "always" relaxes it for the current session only; it is never
  persisted, and a restart returns to asking every time.
- Package-script approvals show the underlying script, and child processes receive a reduced
  environment that omits host credentials.
- Refuses direct invocations of `sudo`, `rm -rf`, `git push`, `git reset --hard`, `mkfs`,
  `diskutil`, power commands and similar operations in addition to requiring approval.
- Commands run without a shell, so pipes, redirection and command substitution are rejected
  rather than executed.
- Commits only when asked, only the files already changed, and **never pushes**. It warns when the
  working tree is dirty and suggests a checkpoint commit, but you make it.
- Stops after `daisy.maxToolActions` (8 by default) tool actions per request.
- Deletions and renames are journaled with their previous contents, so `daisy undo` restores them.

Things it does not protect against: a model that writes bad code you approve, or a command you
approve that has side effects. **Review the Git diff before committing.**

## Uninstall

```bash
npm unlink -g daisy-ai        # remove the `daisy` command
rm -rf ~/.daisy               # remove sessions, undo journals and index caches
```

For the extension, remove **DAISY AI** from the VS Code Extensions view, or:

```bash
code --uninstall-extension daisy-ai.daisy-ai
```

## Project layout

```text
src/core/       shared agent, Ollama client, tools, permissions, Git, context,
                code index, undo journal, sessions, step reporting
src/cli/        Commander + Inquirer front end
src/extension/  VS Code commands, inline completions, sidebar chat webview
tests/          security, tool and feature tests (Vitest) + integration suites
```

## Development

```bash
npm run dev:cli -- ask "What does this project do?"
npm run watch
npm test              # unit tests
npm run test:all      # typecheck + unit + extension, webview and CLI suites
npm run typecheck
```

MIT licensed.
