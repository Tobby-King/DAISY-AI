# Integration suites

These drive the **compiled** output in `dist/`, not the TypeScript sources, so
they test what actually ships. Run them with `npm run test:integration` (which
builds first). `npm test` deliberately skips them — see `vitest.config.ts`.

| Suite | Command | Covers |
| --- | --- | --- |
| `extension.suite.js` | `npm run test:extension` | Activation, all 10 commands, diff/command approval, model routing, config changes |
| `webview.suite.js` | `npm run test:webview` | The chat panel's own inline script: rendering, streaming, the Stop/refresh buttons, HTML-injection safety, CSP |
| `cli.suite.sh` | `npm run test:cli` | Every subcommand plus interactive mode over a real pty — `/mode`, `/model`, `/status`, `/diff`, `/clear`, `/exit`, Ctrl+C |
| `mcp.suite.js` | `npm run test:mcp` | A real MCP client driving `daisy mcp` over a real stdio pipe — the tool set served, the workspace and secret boundaries, and opt-in document rendering |
| `real-model.suite.js` | `npm run test:real` | End-to-end against a live Ollama. Slow (minutes) and needs models installed, so it is not part of `test:integration` |

## How the extension suite runs without VS Code

`fake-vscode.js` implements just enough of the `vscode` API to boot the
extension, and a `Module._resolveFilename` hook makes `require('vscode')`
resolve to it. Every dialog reads its answer from a queue the test controls, so
approvals, quick picks and input boxes are scriptable:

```js
hooks.answers.message.push('Apply');   // the next modal is approved
hooks.answers.quickPick.push(undefined); // the next picker is dismissed
```

`fake-ollama.js` is a real HTTP server speaking Ollama's `/api/tags` and
`/api/chat`, streaming canned replies token by token. Tests push assistant
turns onto `state.script`, including tool-call fences:

```js
ollama.state.script = [
  fence({ tool: 'read_file', args: { path: 'src/math.js' } }),
  'The average function has an off-by-one error.',
];
```

That makes the agent loop deterministic — no model required, and abort paths
are testable because the server streams slowly on demand (`state.tokenDelayMs`).

## Writing CLI tests

Interactive mode needs a TTY, so `cli.suite.sh` drives it through `script(1)`.
Input **must be paced**: inquirer reads whatever is already buffered into a
single readline, so sending several lines at once runs only the first and
silently drops the rest. The `drive` helper handles this, caps every run, and
captures the CLI's real exit status (`script(1)` reports its own, not the
child's).

## What these cannot cover

Pixel rendering, real mouse clicks on modals, and the `editorHasSelection` menu
contributions. Those still need a human in an Extension Development Host:

```
code --extensionDevelopmentPath="$PWD" /path/to/a/test/workspace
```
