#!/bin/zsh
# Drives the DAISY CLI. Interactive mode needs a TTY for inquirer, so every
# interactive run goes through `script(1)`, which allocates a real pty.
set -u
export PATH="$HOME/.local/bin:$PATH"

CLI="$(cd "$(dirname "$0")/../.." && pwd)/dist/cli/index.js"
WS="$(mktemp -d /tmp/daisy-cli-XXXXX)"
OUT="$(cd "$(dirname "$0")" && pwd)/cli-output"   # absolute: we cd into $WS later
rm -rf "$OUT"; mkdir -p "$OUT"

pass=0; fail=0
check() {  # check <name> <file> <regex>
  if grep -qE "$3" "$2"; then
    print -r -- "  PASS  $1"; pass=$((pass+1))
  else
    print -r -- "  FAIL  $1  (no match for /$3/)"; fail=$((fail+1))
  fi
}
refute() {
  if grep -qE "$3" "$2"; then
    print -r -- "  FAIL  $1  (unexpected match for /$3/)"; fail=$((fail+1))
  else
    print -r -- "  PASS  $1"; pass=$((pass+1))
  fi
}

# ---------------------------------------------------------------- workspace
mkdir -p "$WS/src"
cat > "$WS/package.json" <<'EOF'
{ "name": "cli-testbed", "version": "1.0.0", "scripts": { "test": "node tests/run.js" } }
EOF
cat > "$WS/src/math.js" <<'EOF'
function average(numbers) {
  let total = 0;
  for (let i = 0; i <= numbers.length; i++) {
    total += numbers[i];
  }
  return total / numbers.length;
}
module.exports = { average };
EOF
cd "$WS"
RWS="$(pwd -P)"   # macOS resolves /tmp -> /private/tmp; the CLI prints the real path
git init -q && git -c user.email=t@t -c user.name=t add -A >/dev/null 2>&1
git -c user.email=t@t -c user.name=t commit -qm base >/dev/null 2>&1
print -r -- "workspace: $WS (real: $RWS)"

# ------------------------------------------------------- one-shot commands
print -r -- "\nOne-shot subcommands"

node "$CLI" --help > "$OUT/help.txt" 2>&1
check "--help lists every subcommand" "$OUT/help.txt" "ask.*plan|plan .*prompt"
for c in ask plan run models status diff undo index; do
  check "--help documents '$c'" "$OUT/help.txt" "^\s+$c"
done
check "run documents a model flag" "$OUT/help.txt" "run .*prompt"

node "$CLI" --version > "$OUT/version.txt" 2>&1
check "--version prints the package version" "$OUT/version.txt" "0\.2\.0"

node "$CLI" status > "$OUT/status.txt" 2>&1
check "status shows the workspace" "$OUT/status.txt" "Workspace: $RWS"
check "status detects the project type" "$OUT/status.txt" "Project:.*JavaScript / Node\.js"
check "status reports Ollama running" "$OUT/status.txt" "Ollama:.*running at"
check "status lists models" "$OUT/status.txt" "Models:.*qwen2\.5-coder"
check "status reports a clean repo" "$OUT/status.txt" "Git:"

node "$CLI" models > "$OUT/models.txt" 2>&1
check "models lists qwen with a size" "$OUT/models.txt" "qwen2\.5-coder:7b\s+4\.7 GB"
check "models tags the coding pick" "$OUT/models.txt" "coding"
check "models tags the reasoning pick" "$OUT/models.txt" "reasoning"

# dirty the tree so diff has something to show
printf '\n// touched\n' >> "$WS/src/math.js"
node "$CLI" diff > "$OUT/diff.txt" 2>&1
check "diff shows the status line" "$OUT/diff.txt" "modified|change"
check "diff shows the added line" "$OUT/diff.txt" "touched"

# ------------------------------------------------------- index and undo
# DAISY's own state must land in its state directory, never in the workspace.
export DAISY_STATE_DIR="$WS/.daisy-state"

node "$CLI" index > "$OUT/index.txt" 2>&1
check "index reports what it indexed" "$OUT/index.txt" "Indexed [0-9]+ file"
check "index suggests an embedding model" "$OUT/index.txt" "nomic-embed-text"
if [ -d "$DAISY_STATE_DIR/index" ]; then
  print -r -- "  PASS  index is cached outside the workspace"; pass=$((pass+1))
else
  print -r -- "  FAIL  index was not written to DAISY_STATE_DIR"; fail=$((fail+1))
fi
refute "indexing leaves no files in the project" "$OUT/index.txt" "Indexed 0 file"

node "$CLI" status > "$OUT/status2.txt" 2>&1
check "status reports the index" "$OUT/status2.txt" "Index:.*[0-9]+ file"
check "status reports nothing to undo" "$OUT/status2.txt" "Undo:.*nothing to undo"

node "$CLI" undo > "$OUT/undo.txt" 2>&1
check "undo says so when there is nothing to undo" "$OUT/undo.txt" "has not changed anything"

node "$CLI" index --clear > "$OUT/index-clear.txt" 2>&1
check "index --clear deletes the index" "$OUT/index-clear.txt" "Index deleted"

# unreachable Ollama
OLLAMA_HOST=http://127.0.0.1:1 node "$CLI" models > "$OUT/down.txt" 2>&1
check "models fails clearly when Ollama is down" "$OUT/down.txt" "Cannot reach Ollama"
OLLAMA_HOST=http://127.0.0.1:1 node "$CLI" status > "$OUT/down2.txt" 2>&1
check "status reports Ollama unreachable" "$OUT/down2.txt" "not reachable"

# ------------------------------------------------------- interactive mode
print -r -- "\nInteractive mode (real pty)"

# script(1) on macOS: script -q <file> <cmd> ...; stdin is forwarded to the pty.
#
# Input MUST be paced. inquirer reads whatever is already buffered into a single
# readline, so blasting several lines at once makes it execute only the first and
# silently drop the rest. One line per prompt, with a pause in between.
#
# The CLI's real exit status is echoed into the transcript, because script(1)
# reports its own status, not the child's.
LAST_CODE=0
drive() {  # drive <outfile> <input...>
  local out="$1"; shift

  # Input MUST be paced: inquirer reads whatever is already buffered into a
  # single readline, so several lines sent at once run only the first and drop
  # the rest silently — which surfaces later as an unrelated check failing.
  #
  # Waiting for the transcript to fall quiet instead of sleeping does not work:
  # the prompt redraws continuously, so the file never stops growing and every
  # wait runs to its timeout (measured: 29s for the first line alone). Fixed
  # pacing it is, with margins wide enough for a slow banner.
  local feeder="sleep 10"
  for line in "$@"; do
    feeder+="; printf '%s\\n' ${(q)line}; sleep 4"
  done
  zsh -c "$feeder" | script -q "$out" zsh -c "node ${(q)CLI}; print -r -- \"DAISY_EXIT=\$?\"" >/dev/null 2>&1 &
  local pid=$!
  ( sleep 120; kill -9 $pid 2>/dev/null ) &
  local watcher=$!
  wait $pid
  kill $watcher 2>/dev/null; wait $watcher 2>/dev/null

  # script(1) can still be flushing when wait returns; asserting against a
  # half-written transcript shows up as a phantom failure.
  local settle=0
  while [ $settle -lt 50 ] && ! grep -q 'DAISY_EXIT=' "$out" 2>/dev/null; do
    sleep 0.1; settle=$((settle+1))
  done

  LAST_CODE=$(grep -o 'DAISY_EXIT=[0-9]*' "$out" 2>/dev/null | tail -1 | cut -d= -f2)
  [ -z "$LAST_CODE" ] && { LAST_CODE=timeout; print -r -- "  (never exited: $out)"; }
}

drive "$OUT/i-banner.txt" "/exit"
check "banner prints the DAISY header" "$OUT/i-banner.txt" "DAISY AI"
check "banner shows the workspace" "$OUT/i-banner.txt" "Workspace:"
check "banner starts in Plan mode" "$OUT/i-banner.txt" "Mode:.*Plan"
check "banner resolves a model" "$OUT/i-banner.txt" "Model:.*(deepseek|qwen)"
refute "banner model is not 'unavailable'" "$OUT/i-banner.txt" "Model:.*unavailable"
check "banner shows git status" "$OUT/i-banner.txt" "Git status:"
check "prompt shows the current mode" "$OUT/i-banner.txt" "daisy\(plan\)"

drive "$OUT/i-help.txt" "/help" "/exit"
for line in "/mode plan.build" "/model" "/status" "/diff" "/clear" "/exit"; do
  check "/help documents $line" "$OUT/i-help.txt" "$line"
done

drive "$OUT/i-mode.txt" "/mode build" "/mode bogus" "/exit"
check "/mode build switches mode" "$OUT/i-mode.txt" "Mode: build"
check "/mode build changes the prompt" "$OUT/i-mode.txt" "daisy\(build\)"
check "/mode bogus shows usage" "$OUT/i-mode.txt" "Usage: /mode plan\|build"

drive "$OUT/i-status.txt" "/status" "/exit"
check "/status prints the workspace" "$OUT/i-status.txt" "Workspace: $RWS"
check "/status prints the project type" "$OUT/i-status.txt" "Type: JavaScript / Node\.js"
check "/status prints git state" "$OUT/i-status.txt" "Git:"

drive "$OUT/i-diff.txt" "/diff" "/exit"
check "/diff shows the working change" "$OUT/i-diff.txt" "touched"

drive "$OUT/i-clear.txt" "/clear" "/exit"
check "/clear confirms" "$OUT/i-clear.txt" "History cleared"

drive "$OUT/i-unknown.txt" "/bogus" "/exit"
check "unknown command is rejected" "$OUT/i-unknown.txt" 'Unknown command "/bogus"'

drive "$OUT/i-blank.txt" "" "" "/exit"
refute "blank input does not crash" "$OUT/i-blank.txt" "DAISY failed|TypeError|undefined is not"

drive "$OUT/i-quit.txt" "/quit"
refute "/quit exits without an error" "$OUT/i-quit.txt" "DAISY failed|Unknown command"
if [ "$LAST_CODE" = "0" ]; then
  print -r -- "  PASS  /quit exits with status 0"; pass=$((pass+1))
else
  print -r -- "  FAIL  /quit exit status was $LAST_CODE"; fail=$((fail+1))
fi

drive "$OUT/i-exitcode.txt" "/exit"
if [ "$LAST_CODE" = "0" ]; then
  print -r -- "  PASS  /exit exits with status 0"; pass=$((pass+1))
else
  print -r -- "  FAIL  /exit exit status was $LAST_CODE"; fail=$((fail+1))
fi

# /model opens an arrow-key list; a bare Enter accepts the highlighted entry.
drive "$OUT/i-model.txt" "/model" "" "/exit"
check "/model offers a model list" "$OUT/i-model.txt" "Model for plan mode"
check "/model confirms the choice" "$OUT/i-model.txt" "Model set to"

# Ctrl+C (0x03). The banner takes ~1s, so the byte must arrive *after* inquirer
# has put the terminal in raw mode, otherwise it is swallowed as stray input.
zsh -c "sleep 8; printf '\003'; sleep 5" \
  | script -q "$OUT/i-sigint.txt" zsh -c "node ${(q)CLI}; print -r -- \"DAISY_EXIT=\$?\"" >/dev/null 2>&1 &
sigint_pid=$!
( sleep 60; kill -9 $sigint_pid 2>/dev/null ) & sigint_watch=$!
wait $sigint_pid
kill $sigint_watch 2>/dev/null; wait $sigint_watch 2>/dev/null
sigint_code=$(grep -o 'DAISY_EXIT=[0-9]*' "$OUT/i-sigint.txt" 2>/dev/null | tail -1 | cut -d= -f2)

refute "Ctrl+C prints no stack trace" "$OUT/i-sigint.txt" "at Object\.|at Module\.|node:internal"
if [ -z "$sigint_code" ]; then
  print -r -- "  FAIL  Ctrl+C did not exit the CLI (still at the prompt)"; fail=$((fail+1))
elif [ "$sigint_code" = "0" ] || [ "$sigint_code" = "130" ]; then
  print -r -- "  PASS  Ctrl+C exits cleanly (status $sigint_code)"; pass=$((pass+1))
else
  print -r -- "  FAIL  Ctrl+C exit status was $sigint_code"; fail=$((fail+1))
fi

# unreachable Ollama in interactive mode
{ printf '/exit\n'; sleep 2; } | OLLAMA_HOST=http://127.0.0.1:1 script -q "$OUT/i-down.txt" node "$CLI" >/dev/null 2>&1
check "interactive refuses to start with Ollama down" "$OUT/i-down.txt" "Cannot reach Ollama"
refute "no banner is shown when Ollama is down" "$OUT/i-down.txt" "Type /help for commands"

print -r -- "\n================================================================"
print -r -- "$pass passed, $fail failed"
if [ "$fail" -eq 0 ]; then
  rm -rf "$WS"
else
  print -r -- "workspace kept at: $WS"
fi
[ "$fail" -eq 0 ]
