# DAISY AI

A local AI coding assistant that runs entirely on your machine through [Ollama](https://ollama.com).
No cloud, no accounts, no API keys.

DAISY ships as two front ends over one shared core:

- a **command-line tool** (`daisy`)
- a **VS Code extension** (`DAISY AI`)

Both use the same agent, tools, permission rules and Git helpers in `src/core/`.

## What it does

DAISY inspects your project, reads only the files it needs, and either explains the code or
changes it — asking for approval every time it writes a file or runs a command.

- Detects the project type, scripts and Git status
- Lists files, searches filenames and file contents, reads relevant files
- Explains code and produces numbered implementation plans
- Generates patches and edits files **after approval**
- Runs approved terminal commands and tests
- Shows Git status and diffs, and summarises what changed

Two modes:

| Mode | Can do | Cannot do |
| --- | --- | --- |
| **Plan** | list, read, search, `git status`, `git diff`, explain, plan | write files, patch files, run commands |
| **Build** | everything in Plan, plus write, patch and run — each needing approval | delete files, commit, push |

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
ollama pull qwen2.5-coder:7b     # coding: generation, edits, patches, tests
ollama pull deepseek-r1:7b       # reasoning: plans, debugging, architecture
```

Any installed model works — `daisy models` lists them and marks the suggested pair.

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
several minutes. DAISY compensates for small models in three ways:

- It pre-reads the files most relevant to your request before the first model turn, so answers
  are grounded even when a model never calls a tool on its own.
- Its tool-call parser accepts the malformed JSON these models emit in practice: arguments
  flattened to the top level, raw newlines inside strings, unescaped quotes, missing closing fences,
  and common argument aliases (`file_path`, `cmd`, `code`).
- It stops after three identical tool failures instead of burning the whole action budget.

Being specific helps a lot: name the file and the change you want.

## CLI commands

| Command | What it does |
| --- | --- |
| `daisy` | Interactive session (starts in Plan mode) |
| `daisy ask "Explain this project"` | One read-only question |
| `daisy plan "Add authentication"` | Implementation plan, no changes |
| `daisy run "Fix the TypeScript errors"` | Build mode; asks before every edit and command |
| `daisy models` | List installed Ollama models |
| `daisy status` | Workspace, Ollama and Git status |
| `daisy diff` | Show the current Git diff |

Inside the interactive session:

```text
/mode plan|build   switch agent mode
/model             choose the model for the current mode
/status            project and Git status
/diff              show the Git diff
/clear             clear conversation history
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

? Approve this change? (y/N)
```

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
| DAISY: Select Model | — |
| DAISY: Check Ollama Connection | — |

Selection commands use the highlighted text; with no selection they use the whole file.
Proposed edits open in VS Code's built-in diff view and are only written after you click **Apply**.
Approved commands run as a captured workspace process. DAISY reports the exit code and bounded output,
and stopping the request terminates the process group.

### Settings

| Setting | Default |
| --- | --- |
| `daisy.ollamaHost` | `http://localhost:11434` |
| `daisy.defaultCodingModel` | *(auto-detected)* |
| `daisy.defaultReasoningModel` | *(auto-detected)* |
| `daisy.maxToolActions` | `8` |
| `daisy.requireCommandApproval` | `true` |
| `daisy.requireEditApproval` | `true` |
| `daisy.contextTokens` | `16384` |
| `daisy.keepAlive` | `30m` |

`daisy.contextTokens` matters most. Ollama sizes the context from available VRAM
(`OLLAMA_CONTEXT_LENGTH — default: 4k/32k/256k based on VRAM`), and on a 16 GB Mac that means
**4096 tokens — smaller than DAISY's prompt**. Measured directly: a 6000-token request was
processed as only 2050 tokens, the discarded part starting with the system prompt that defines
the tools and the security rules. `qwen2.5-coder:7b` itself supports 32768.

DAISY therefore requests the window explicitly. 16384 covers a full 8-action run, which reaches
roughly 16.5k tokens; it loads at about 5.5 GB on a 16 GB M1. Lower it if you run out of memory —
DAISY also trims its own conversation to fit, so a smaller window costs history, not correctness.
The CLI reads `DAISY_CONTEXT_TOKENS` and `DAISY_KEEP_ALIVE`.

## Security limitations

DAISY is deliberately restricted:

- Works only inside the open workspace; absolute paths and `../` traversal are rejected.
- Never reads `.env` files, keys, certificates or other credential files.
- Skips `node_modules`, `.git`, `dist`, `build`, `coverage`, `.next`, `.cache`, lockfiles and binaries.
- Requires approval before writes unless you explicitly disable edit approval.
- Requires approval before commands. If command approval is explicitly disabled, only recognized
  validation commands such as tests, builds, status, and diffs can run.
- Refuses `sudo`, `rm -rf`, `git push`, `git reset --hard`, `mkfs`, `diskutil`, `shutdown`,
  `reboot`, `curl … | sh` and similar, even if you approve them.
- Never commits and never pushes. It warns when the working tree is dirty and suggests a
  checkpoint commit, but you make it.
- Stops after `daisy.maxToolActions` (8 by default) tool actions per request.

Things it does not protect against: a model that writes bad code you approve, or a command you
approve that has side effects. **Review the Git diff before committing.**

## Uninstall

```bash
npm unlink -g daisy-ai        # remove the `daisy` command
```

For the extension, remove **DAISY AI** from the VS Code Extensions view, or:

```bash
code --uninstall-extension daisy-ai.daisy-ai
```

## Project layout

```text
src/core/       shared agent, Ollama client, tools, permissions, Git, context
src/cli/        Commander + Inquirer front end
src/extension/  VS Code commands and the sidebar chat webview
tests/          security and tool tests (Vitest)
```

## Development

```bash
npm run dev:cli -- ask "What does this project do?"
npm run watch
npm test
npm run typecheck
```

MIT licensed.
