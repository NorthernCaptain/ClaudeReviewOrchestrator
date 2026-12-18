#!/usr/bin/env bash
# Copyright AlpineReplay Inc, 2026. All rights reserved.
# Author: Leo Khramov
#
# Idempotent installer for the review orchestrator.
#
# Default mode wires up:
#   - ~/.config/review-orchestrator/config.json (with a generated authToken)
#   - ~/.config/review-orchestrator/mcp-headers.sh
#   - ~/.claude/hooks/stop-review.mjs            (Stop hook)
#   - ~/.claude/hooks/notify-change.mjs          (PostToolUse hook —
#     change-notification fast path for the review server)
#   - ~/.claude/hooks/signed-client.mjs          (the signed-request
#     client both hooks import)
#   - ~/.cache/review-orchestrator/hook-credentials.json (the hooks'
#     fallback when config.json is caught mid-edit)
#   - the mcpServers.review entry in ~/.claude.json
#   - the Stop + PostToolUse hook entries in ~/.claude/settings.json
#   - the review-orchestrator block in ~/.claude/CLAUDE.md
#   - the gemini reviewer's effort aliases in ~/.gemini/settings.json
#     ($GEMINI_CLI_HOME/.gemini when set)
#
# Pass --codex to ALSO wire codex CLI as a main developer (additive —
# the Claude wiring above still runs):
#   - ~/.codex/hooks/stop-review.mjs + notify-change.mjs + signed-client.mjs
#     (reused as-is)
#   - the [mcp_servers.review] table in ~/.codex/config.toml
#   - the Stop + PostToolUse entries in ~/.codex/hooks.json
#   - the code-review-loop skill in ~/.codex/skills/code-review-loop/
#
# Pass --opencode to ALSO wire opencode CLI as a main developer (additive):
#   - ~/.config/opencode/plugin/review-orchestrator.js (auto-discovered;
#     replaces both hooks AND the MCP config entry — see the plugin header)
#   - ~/.config/review-orchestrator/lib/stop-review.mjs + signed-client.mjs
#     (the /review protocol the plugin imports; the same files the other
#     CLIs run as hooks)
#   - the code-review-loop skill in ~/.config/opencode/skill/
#   - the review-orchestrator block in ~/.config/opencode/AGENTS.md
#
# Pass --launch to also drop the launchd plist into
# ~/Library/LaunchAgents and bootstrap it as a background agent.
#
# Every step is idempotent: rerunning produces no change unless source
# bytes have actually drifted, and backups are written to
# <path>.bak.<utc-ts> only when bytes change.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")" && pwd -P)"

LAUNCH=0
DRY_RUN=0
CODEX=0
OPENCODE=0
HOME_DIR="${HOME:-}"
HOME_FROM_FLAG=0

usage() {
    cat <<'EOF'
Usage: ./install.sh [--codex] [--opencode] [--launch] [--dry-run] [--home <dir>] [--help]

  --codex      Also wire codex CLI as a main developer (config.toml MCP
               entry, hooks.json Stop + PostToolUse, and the
               code-review-loop skill in ~/.codex). Additive — the Claude
               wiring still runs.
  --opencode   Also wire opencode CLI as a main developer (the
               review-orchestrator plugin, the shared protocol lib, the
               code-review-loop skill, and the AGENTS.md block in
               ~/.config/opencode). Additive. Restart opencode afterwards
               — it loads config once at startup.
  --launch     Also install the launchd plist in ~/Library/LaunchAgents
               and bootstrap the daemon. Without this, the daemon must
               be started manually (npm start) for the MCP entry and
               Stop hook to do anything.
  --dry-run    Print what would happen without writing.
  --home DIR   Install into DIR/.config, DIR/.claude, DIR/.codex,
               DIR/.gemini instead of $HOME. Primarily for the test
               harness.
  --help, -h   Show this help.

Idempotent: rerun any time. Existing authToken is preserved.
EOF
}

while [ $# -gt 0 ]; do
    case "$1" in
        --codex) CODEX=1; shift ;;
        --opencode) OPENCODE=1; shift ;;
        --launch) LAUNCH=1; shift ;;
        --dry-run) DRY_RUN=1; shift ;;
        --home)
            shift
            [ $# -gt 0 ] || { echo "--home needs a value" >&2; exit 1; }
            HOME_DIR="$1"; HOME_FROM_FLAG=1; shift ;;
        --help|-h) usage; exit 0 ;;
        *) echo "unknown arg: $1" >&2; usage; exit 1 ;;
    esac
done

if [ -z "$HOME_DIR" ]; then
    echo "HOME is empty and --home not supplied" >&2
    exit 1
fi
HOME_DIR="$(cd "$HOME_DIR" && pwd -P)"

CONFIG_DIR="$HOME_DIR/.config/review-orchestrator"
CONFIG_PATH="$CONFIG_DIR/config.json"
HEADERS_SCRIPT="$CONFIG_DIR/mcp-headers.sh"
CLAUDE_DIR="$HOME_DIR/.claude"
HOOKS_DIR="$CLAUDE_DIR/hooks"
HOOK_PATH="$HOOKS_DIR/stop-review.mjs"
NOTIFY_HOOK_PATH="$HOOKS_DIR/notify-change.mjs"
SIGNED_CLIENT_PATH="$HOOKS_DIR/signed-client.mjs"
CLAUDE_JSON="$HOME_DIR/.claude.json"
SETTINGS_JSON="$CLAUDE_DIR/settings.json"
CLAUDE_MD="$CLAUDE_DIR/CLAUDE.md"
# The gemini CLI keeps its settings under $GEMINI_CLI_HOME/.gemini when
# that is set (the CLI's own override of its home), so the aliases go
# where the reviewer's gemini reads them. --home wins, so a test install
# stays inside DIR.
GEMINI_HOME="$HOME_DIR"
if [ "$HOME_FROM_FLAG" -eq 0 ] && [ -n "${GEMINI_CLI_HOME:-}" ]; then
    GEMINI_HOME="$GEMINI_CLI_HOME"
    # A relative home is resolved here: reviews run in other folders.
    case "$GEMINI_HOME" in /*) ;; *) GEMINI_HOME="$PWD/$GEMINI_HOME" ;; esac
    # One spelling per folder (no trailing slash, symlinks resolved), so
    # the record and the plist's HOME comparison see the same path.
    if [ -d "$GEMINI_HOME" ]; then GEMINI_HOME="$(cd "$GEMINI_HOME" && pwd -P)"; fi
fi
GEMINI_DIR="$GEMINI_HOME/.gemini"
GEMINI_SETTINGS="$GEMINI_DIR/settings.json"
GEMINI_HOME_RECORD="$CONFIG_DIR/gemini-home"
CODEX_DIR="$HOME_DIR/.codex"
CODEX_HOOKS_DIR="$CODEX_DIR/hooks"
CODEX_STOP_HOOK="$CODEX_HOOKS_DIR/stop-review.mjs"
CODEX_NOTIFY_HOOK="$CODEX_HOOKS_DIR/notify-change.mjs"
CODEX_SIGNED_CLIENT="$CODEX_HOOKS_DIR/signed-client.mjs"
CODEX_CONFIG_TOML="$CODEX_DIR/config.toml"
CODEX_HOOKS_JSON="$CODEX_DIR/hooks.json"
CODEX_SKILL="$CODEX_DIR/skills/code-review-loop/SKILL.md"
OPENCODE_DIR="$HOME_DIR/.config/opencode"
OPENCODE_PLUGIN="$OPENCODE_DIR/plugin/review-orchestrator.js"
OPENCODE_SKILL="$OPENCODE_DIR/skill/code-review-loop/SKILL.md"
OPENCODE_AGENTS_MD="$OPENCODE_DIR/AGENTS.md"
LIB_STOP_REVIEW="$CONFIG_DIR/lib/stop-review.mjs"
LIB_SIGNED_CLIENT="$CONFIG_DIR/lib/signed-client.mjs"
LAUNCHAGENTS_DIR="$HOME_DIR/Library/LaunchAgents"
PLIST_NAME="com.leo.review-orchestrator.plist"
PLIST_DST="$LAUNCHAGENTS_DIR/$PLIST_NAME"
PLIST_SRC="$REPO_ROOT/launchd/$PLIST_NAME"

SUMMARY=()

note() { SUMMARY+=("$1"); }

# Echo what we'd do under --dry-run; do nothing.
maybe() {
    if [ "$DRY_RUN" -eq 1 ]; then
        echo "[dry-run] $*"
        return 1
    fi
    return 0
}

# Compare bytes; install only if differ. Reports "installed" when the
# destination did not exist beforehand, "updated" when bytes drifted.
install_file_idempotent() {
    local src="$1"
    local dst="$2"
    local mode="$3"
    local label="$4"
    if [ -f "$dst" ] && cmp -s "$src" "$dst"; then
        note "  unchanged: $label ($dst)"
        return 0
    fi
    local existed=0
    [ -f "$dst" ] && existed=1
    if ! maybe "install file: $src → $dst (mode $mode)"; then return 0; fi
    mkdir -p "$(dirname "$dst")"
    cp "$src" "$dst"
    chmod "$mode" "$dst"
    if [ "$existed" -eq 1 ]; then
        note "  updated:   $label ($dst)"
    else
        note "  installed: $label ($dst)"
    fi
}

# Write mcp-headers.sh from a heredoc — content is deterministic.
write_headers_script() {
    local target="$1"
    local config="$2"
    local tmp; tmp="$(mktemp)"
    cat > "$tmp" <<HEADERS
#!/usr/bin/env bash
# Auto-generated by review-orchestrator install.sh. Do not edit.
set -euo pipefail
config="$config"
node --input-type=module -e '
  import { readFileSync } from "node:fs"
  const cfg = JSON.parse(readFileSync(process.argv[1], "utf8"))
  process.stdout.write(JSON.stringify({ "X-Review-Token": cfg.authToken }))
' "\$config"
HEADERS
    if [ -f "$target" ] && cmp -s "$tmp" "$target"; then
        rm -f "$tmp"
        note "  unchanged: mcp-headers.sh ($target)"
        return 0
    fi
    if ! maybe "write headers script: $target"; then
        rm -f "$tmp"
        return 0
    fi
    mkdir -p "$(dirname "$target")"
    mv "$tmp" "$target"
    chmod 0700 "$target"
    note "  installed: mcp-headers.sh ($target)"
}

# Render the launchd plist via the Node helper. Done in JS so that
# paths containing `&` or `|` cannot corrupt the substitution (they would
# under raw sed). Returns:
#   0 = wrote new/updated plist
#   1 = unchanged on disk (no signal needed)
#   2 = dry-run skip
render_plist() {
    local src="$1"
    local dst="$2"
    local node_bin="$3"
    local repo_root="$4"
    local home="$5"
    local gemini_home="$6"
    if ! maybe "render plist: $src → $dst"; then return 2; fi
    mkdir -p "$(dirname "$dst")"
    local out
    if ! out="$(node "$REPO_ROOT/install/render-plist.mjs" \
            "$src" "$dst" "$node_bin" "$repo_root" "$home" "$gemini_home" \
            "${REVIEW_LAUNCHD_PATH:-}" "${REVIEW_LAUNCHD_FNOX_BIN:-}" "${REVIEW_LAUNCHD_FNOX_CONFIG:-}" \
            "${REVIEW_LAUNCHD_CODEX_CHATGPT:-}" 2>&1)"; then
        echo "install: render-plist failed: $out" >&2
        exit 1
    fi
    local action="${out%%:*}"
    note "  $action: launchd plist ($dst)"
    if [ "$action" = "unchanged" ]; then return 1; fi
    return 0
}

# Run a Node install helper; capture its single-line status output and
# fold it into SUMMARY.
run_helper() {
    local label="$1"; shift
    local script="$1"; shift
    if ! maybe "run helper: $label"; then return 0; fi
    local out
    out="$(node "$script" "$@")" || {
        echo "install: helper $label failed: $out" >&2
        exit 1
    }
    # Helper output is "action:path".
    local action="${out%%:*}"
    local path_part="${out#*:}"
    note "  $action: $label ($path_part)"
}

echo "review-orchestrator install"
echo "  REPO_ROOT: $REPO_ROOT"
echo "  HOME:      $HOME_DIR"
echo "  --codex:   $([ "$CODEX" -eq 1 ] && echo yes || echo no)"
echo "  --opencode:$([ "$OPENCODE" -eq 1 ] && echo " yes" || echo " no")"
echo "  --launch:  $([ "$LAUNCH" -eq 1 ] && echo yes || echo no)"
echo "  --dry-run: $([ "$DRY_RUN" -eq 1 ] && echo yes || echo no)"
echo

# 0. The gemini reviewer's effort aliases. The gemini CLI has no flag
# for the thinking level, so each model + effort the reviewer offers is
# a named alias in ~/.gemini/settings.json (see GEMINI_EFFORTS in
# server/src/core/review/gemini.js). Written even before gemini has run
# (the file is created then), so the dashboard's gemini efforts work as
# soon as gemini is installed; gemini keeps them when it adds its own
# settings. First, because the helper refuses while gemini runs, and
# then nothing else has been changed yet.
# The helper also adds this gemini home to the record (one per line),
# under the same lock; uninstall.sh cleans every home listed. Earlier
# homes keep their aliases: a server still pinned to one keeps working.
run_helper "~/.gemini/settings.json (reviewer aliases)" "$REPO_ROOT/install/merge-gemini-settings.mjs" \
    "$GEMINI_SETTINGS" "$CONFIG_PATH" "$GEMINI_HOME_RECORD"

# 1. authToken + config.json (under the config lock; also refreshes
# ~/.cache/review-orchestrator/hook-credentials.json)
run_helper "config.json" "$REPO_ROOT/install/ensure-token.mjs" "$CONFIG_PATH" "$HOME_DIR"

# 2. mcp-headers.sh
write_headers_script "$HEADERS_SCRIPT" "$CONFIG_PATH"

# 3a. Stop hook. The signed client goes first: a hook that fires mid-install
# must find the module it imports.
install_file_idempotent "$REPO_ROOT/hooks/signed-client.mjs" "$SIGNED_CLIENT_PATH" 0644 "signed client"
install_file_idempotent "$REPO_ROOT/hooks/stop-review.mjs" "$HOOK_PATH" 0700 "Stop hook"

# 3b. PostToolUse hook — drives the change-notification fast path so
# the server can short-circuit redundant reviews when nothing changed.
install_file_idempotent "$REPO_ROOT/hooks/notify-change.mjs" "$NOTIFY_HOOK_PATH" 0700 "PostToolUse hook"

# 4a. Read the actual port/bind out of the config so the MCP URL we wire
# into ~/.claude.json (and the /healthz probe under --launch) point at the
# daemon the user actually configured. clientHost is the form to use in
# URLs: wildcard binds normalized to loopback, IPv6 bracketed.
PORT=7777
BIND="127.0.0.1"
CLIENT_HOST="127.0.0.1"
if [ -f "$CONFIG_PATH" ]; then
    if ! ENDPOINT="$(node "$REPO_ROOT/install/read-config-endpoint.mjs" "$CONFIG_PATH")"; then
        echo "install: failed to read endpoint from $CONFIG_PATH" >&2
        exit 1
    fi
    # ENDPOINT is "port\tbind\tclientHost".
    PORT="${ENDPOINT%%	*}"
    REST="${ENDPOINT#*	}"
    BIND="${REST%%	*}"
    CLIENT_HOST="${REST#*	}"
    CLIENT_HOST="${CLIENT_HOST%$'\n'}"
fi
echo "  endpoint:  $BIND:$PORT (client URL host: $CLIENT_HOST)"

# 4b. mcp entry in ~/.claude.json — pass the resolved port/bind so the
# entry matches the daemon's actual address.
run_helper "~/.claude.json (MCP entry)" "$REPO_ROOT/install/merge-mcp.mjs" \
    "$CLAUDE_JSON" "$HEADERS_SCRIPT" "$PORT" "$CLIENT_HOST"

# 5a. Stop hook entry in ~/.claude/settings.json. The harness timeout is
# a fixed value (one buffer above the hook's hard wait ceiling), so it
# never desyncs from runtime config — no need to pass the config path.
run_helper "~/.claude/settings.json (Stop hook)" "$REPO_ROOT/install/merge-stop-hook.mjs" "$SETTINGS_JSON" "$HOOK_PATH"

# 5b. PostToolUse hook entry in ~/.claude/settings.json (Write|Edit|MultiEdit,
# 3s timeout — see install/merge-post-tool-use-hook.mjs).
run_helper "~/.claude/settings.json (PostToolUse hook)" "$REPO_ROOT/install/merge-post-tool-use-hook.mjs" "$SETTINGS_JSON" "$NOTIFY_HOOK_PATH"

# 6. claude-md-snippet.md into ~/.claude/CLAUDE.md
run_helper "~/.claude/CLAUDE.md (snippet)" "$REPO_ROOT/install/merge-claude-md.mjs" "$CLAUDE_MD" "$REPO_ROOT/claude-md-snippet.md"

# 6c. (optional) codex CLI as a main developer. The hook SCRIPTS are the
# same ones Claude uses (identical stdin + decision:block contract); only
# the registration shape differs (config.toml MCP + hooks.json + skill).
if [ "$CODEX" -eq 1 ]; then
    install_file_idempotent "$REPO_ROOT/hooks/signed-client.mjs" "$CODEX_SIGNED_CLIENT" 0644 "codex signed client"
    install_file_idempotent "$REPO_ROOT/hooks/stop-review.mjs" "$CODEX_STOP_HOOK" 0700 "codex Stop hook"
    install_file_idempotent "$REPO_ROOT/hooks/notify-change.mjs" "$CODEX_NOTIFY_HOOK" 0700 "codex PostToolUse hook"
    install_file_idempotent "$REPO_ROOT/codex/skill/SKILL.md" "$CODEX_SKILL" 0644 "codex skill"
    run_helper "~/.codex/config.toml (MCP entry)" "$REPO_ROOT/install/merge-codex-mcp.mjs" \
        "$CODEX_CONFIG_TOML" "$CONFIG_PATH" "$PORT" "$CLIENT_HOST"
    run_helper "~/.codex/hooks.json (Stop + PostToolUse)" "$REPO_ROOT/install/merge-codex-hooks.mjs" \
        "$CODEX_HOOKS_JSON" "$CODEX_STOP_HOOK" "$CODEX_NOTIFY_HOOK"
else
    note "  skipped:   codex wiring (--codex not passed)"
fi

# 6d. (optional) opencode CLI as a main developer. opencode has no external
# hook process and no blocking end-of-turn hook, so one auto-discovered
# plugin covers all three jobs the other CLIs split across hooks + config:
# MCP registration, change notification, and the end-of-turn review. It
# imports the /review protocol from the installed copy of the same
# stop-review.mjs the other two run, so the three clients cannot drift.
if [ "$OPENCODE" -eq 1 ]; then
    install_file_idempotent "$REPO_ROOT/hooks/signed-client.mjs" "$LIB_SIGNED_CLIENT" 0644 "opencode signed client"
    install_file_idempotent "$REPO_ROOT/hooks/stop-review.mjs" "$LIB_STOP_REVIEW" 0644 "opencode protocol lib"
    install_file_idempotent "$REPO_ROOT/opencode/plugin/review-orchestrator.js" "$OPENCODE_PLUGIN" 0644 "opencode plugin"
    install_file_idempotent "$REPO_ROOT/opencode/skill/SKILL.md" "$OPENCODE_SKILL" 0644 "opencode skill"
    run_helper "~/.config/opencode/AGENTS.md (snippet)" "$REPO_ROOT/install/merge-claude-md.mjs" \
        "$OPENCODE_AGENTS_MD" "$REPO_ROOT/opencode-agents-snippet.md"
else
    note "  skipped:   opencode wiring (--opencode not passed)"
fi

# 7. (optional) launchd
if [ "$LAUNCH" -eq 1 ]; then
    NODE_BIN="$(command -v node)"
    if [ -z "$NODE_BIN" ]; then
        echo "install: node not on PATH; cannot install launchd plist" >&2
        exit 1
    fi

    # The plist points its StandardOut/StandardErr at ~/.claude/logs/.
    # launchd refuses to start the agent if that directory doesn't
    # already exist, so create it before bootstrapping.
    LOGS_DIR="$HOME_DIR/.claude/logs"
    if ! maybe "mkdir $LOGS_DIR"; then
        :
    else
        mkdir -p "$LOGS_DIR"
    fi

    render_plist "$PLIST_SRC" "$PLIST_DST" "$NODE_BIN" "$REPO_ROOT" "$HOME_DIR" "$GEMINI_HOME" || true

    if ! maybe "launchctl bootstrap"; then
        :
    else
        DOMAIN="gui/$(id -u)"
        # Bootout if already loaded (idempotent rerun); ignore failure.
        launchctl bootout "$DOMAIN/com.leo.review-orchestrator" 2>/dev/null || true
        if ! launchctl bootstrap "$DOMAIN" "$PLIST_DST"; then
            echo "install: launchctl bootstrap failed for $PLIST_DST" >&2
            echo "  Try: launchctl bootstrap $DOMAIN $PLIST_DST" >&2
            echo "  Check: tail -n 50 $LOGS_DIR/review-server.err.log" >&2
            exit 1
        fi

        # Probe /healthz to confirm the daemon actually came up. Retry
        # for ~10s with a short backoff — launchd may take a moment to
        # spawn node.
        HEALTH_URL="http://${CLIENT_HOST}:${PORT}/healthz"
        echo "  waiting:   ${HEALTH_URL}"
        OK=0
        for i in 1 2 3 4 5 6 7 8 9 10; do
            if curl -sf --max-time 1 "$HEALTH_URL" >/dev/null 2>&1; then
                OK=1
                break
            fi
            sleep 1
        done
        if [ "$OK" -ne 1 ]; then
            echo "install: bootstrap succeeded but /healthz never returned 200 at $HEALTH_URL" >&2
            echo "  Check: tail -n 50 $LOGS_DIR/review-server.err.log" >&2
            exit 1
        fi
        note "  launched:  launchd agent $DOMAIN/com.leo.review-orchestrator (verified via /healthz)"
    fi
else
    note "  skipped:   launchd plist (--launch not passed; daemon must be started manually with \`npm start\`)"
fi

echo
echo "Summary:"
# `${SUMMARY[@]+...}` keeps `set -u` happy when SUMMARY is empty (dry-run).
for line in ${SUMMARY[@]+"${SUMMARY[@]}"}; do
    printf '%s\n' "$line"
done
echo

if [ "$LAUNCH" -eq 0 ]; then
    echo "review-orchestrator: install complete."
    echo "Start the daemon now with:  (cd $REPO_ROOT && npm start)"
else
    echo "review-orchestrator: install complete (launchd agent installed)."
fi

if [ "$OPENCODE" -eq 1 ]; then
    echo "opencode loads its config once at startup — restart it to pick this up."
fi
