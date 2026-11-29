#!/usr/bin/env bash
# Remove Rust build artifacts in src-tauri/target not used in the last N days
# (default 14). Keeps the current build warm; clears stale copies left by
# dependency, feature, or toolchain changes.
#
#   scripts/sweep-target.sh          # sweep artifacts older than 14 days
#   scripts/sweep-target.sh 30       # older than 30 days
#   scripts/sweep-target.sh --dry    # show what would go, delete nothing
set -euo pipefail

DAYS=14
DRY=""
for arg in "$@"; do
  case "$arg" in
    --dry|-n) DRY="--dry-run" ;;
    ''|*[!0-9]*) echo "usage: $0 [days] [--dry]" >&2; exit 2 ;;
    *) DAYS="$arg" ;;
  esac
done

cd "$(dirname "$0")/../src-tauri"

if ! cargo sweep --version >/dev/null 2>&1; then
  echo "cargo-sweep is not installed. Install it with:  cargo install cargo-sweep" >&2
  exit 1
fi

# Don't pull files out from under a running dev/lab build.
if pgrep -f "src-tauri/target/.*/decklab" >/dev/null; then
  echo "DeckLab is running from src-tauri/target — close the app/lab first." >&2
  exit 1
fi

echo "Before: $(du -sh target | cut -f1)"
cargo sweep $DRY --time "$DAYS"
echo "After:  $(du -sh target | cut -f1)"
