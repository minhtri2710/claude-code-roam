#!/usr/bin/env bash
# Read-only prerequisites check for the pilot walkthrough in README.md.
set -uo pipefail
usage() { printf 'Usage: %s [--check] [--run-destructive]\n' "${0##*/}"; }
for arg in "$@"; do
  case "$arg" in
    --check|--run-destructive) ;; # No state-changing actions are implemented.
    -h|--help) usage; exit 0 ;;
    *) printf 'Unknown option: %s\n' "$arg" >&2; usage >&2; exit 2 ;;
  esac
done
fail=0
ok() { printf '[CHECK] %s — OK\n' "$1"; }
bad() { printf '[CHECK] %s — FAIL (%s)\n' "$1" "$2"; fail=1; }
manual() { printf '[MANUAL] %s — not run\n' "$1"; }
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd) || exit 1
roam=${PI_ROAM_COMMAND:-pi-roam}
claude_bin=${PI_CLAUDE_CODE_COMMAND:-claude}
if [[ "$claude_bin" == claude ]] && ! command -v claude >/dev/null 2>&1; then
  claude_bin="$HOME/.local/bin/claude"
fi
# 1. Inspect prerequisites, without initiating sign-in or inference.
if command -v "$claude_bin" >/dev/null && command -v "$roam" >/dev/null &&
   node -e 'const [a,b,c]=process.versions.node.split(".").map(Number); process.exit(a>26 || a===26 && (b>15 || b===15 && c>=1) ? 0 : 1)' &&
   [[ -r "$root/plugin.json" && -r "$root/package-lock.json" ]]; then
  ok '1. Pilot tools and manifests'
else
  bad '1. Pilot tools and manifests' 'check host executables, Node version and checkout'
fi
# 2–4. These steps require explicit actions or can spend account quota.
manual '2. Claude Code browser login'
manual '3. Install on isolated Pi and create private provider'
manual '4. Select model and send a live prompt (can spend quota)'
exit "$fail"
