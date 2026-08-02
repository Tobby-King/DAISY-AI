# Working on DAISY

Local AI coding assistant: a CLI and a VS Code extension over one shared core,
talking to Ollama. Everything runs on this machine — no cloud service, no
telemetry, no network at all unless the user explicitly allows a host.

## Layout

| Path | What lives there |
| --- | --- |
| `src/core/` | Everything real: the agent loop, tool protocol, permissions, Ollama client, git, documents, MCP. Both hosts share it. |
| `src/cli/index.ts` | Subcommands plus the interactive REPL. Approvals are inquirer prompts. |
| `src/extension/` | Webview chat panel, commands, inline completions. Approvals are VS Code dialogs. |
| `tests/*.test.ts` | Unit tests, run by `npm test`. |
| `tests/integration/` | Suites driving the **compiled** output in `dist/`. See its README. |

New behaviour belongs in `src/core` wherever it could serve both hosts. A host
file should only contain what genuinely needs that host's API.

## Rules that are not negotiable

- **Every file change and command needs the user's approval.** Plan mode is
  read-only and enforced in `permissions.ts`, not by asking the model nicely.
  Never add a path that writes or executes without going through `Approvals`.
- **Paths stay inside the workspace.** Use `resolveWorkspacePath` /
  `validateWorkspaceRealPath`. Secret files (`.env`, keys) and ignored
  directories are refused even when the model asks directly.
- **Web content is untrusted data.** Never let fetched text act as instructions.
- **The extension ships as a single esbuild bundle** with no `node_modules`.
  A dependency that loads files from its own package directory at runtime will
  work in tests and fail once installed — this is why the PDF writer and the PDF
  text extractor are hand-rolled. Check any new dependency against the bundle
  before relying on it.

## Conventions

- TypeScript compiled to CommonJS; Node 20; no build step beyond `tsc` +
  esbuild. Prefer the standard library over a new dependency.
- Comments explain *why*, not what. If a line looks odd, say what would break
  without it.
- Errors return `ToolResult` (`ok` / `fail`) rather than throwing, so the model
  gets a message it can act on instead of a stack trace.
- User-facing strings are plain sentences. No jargon in an approval dialog — the
  user is deciding whether to let something touch their files.

## Testing

```
npm run test:all      # typecheck + unit + build + integration
npm test              # unit only, fast
npm run test:mcp      # a real MCP client over a real pipe
```

Integration suites run the *compiled* output, not the sources, so they catch
bundling problems that unit tests cannot. When you change a tool, add coverage
to `tests/integration/extension.suite.js` as well as a unit test.

The CLI suite drives a real pty and is timing-sensitive: input must be paced,
because inquirer reads whatever is already buffered into a single prompt.

## Models

`qwen2.5-coder:7b` for code, and the reasoning slot deliberately avoids
`deepseek-r1` — reasoning-style models ignore the tool protocol and answer from
memory. `suggestModels` encodes this; do not "fix" it by preferring r1.

Small local models need grounding more than cleverness: preloading the right
file beats a longer prompt. They also emit malformed tool calls often, which is
why `extractToolCall` is deliberately lenient.
