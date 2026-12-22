#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/install-local.sh --bin-dir <dir> [--force]

Safely links the local Swarmloop CLI (<repo>/bin/swarmloop.ts) into an
explicitly chosen directory as `<dir>/swarmloop`.

Options:
  --bin-dir <dir>   Required target directory for the `swarmloop` symlink.
                    This script never mutates /usr/local/bin or ~/.local/bin
                    unless you explicitly pass that directory via --bin-dir.
  --force           Overwrite an existing non-symlink file at <dir>/swarmloop.
  -h, --help        Show this help message.

Examples:
  ./scripts/install-local.sh --bin-dir "$HOME/.local/bin"
  ./scripts/install-local.sh --bin-dir /tmp/swarmloop-bin
EOF
}

BIN_DIR=""
FORCE=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --bin-dir)
      if [[ $# -lt 2 || -z "${2:-}" || "${2}" == -* ]]; then
        echo "Error: --bin-dir requires a directory path." >&2
        usage >&2
        exit 2
      fi
      BIN_DIR="$2"
      shift 2
      ;;
    --bin-dir=*)
      BIN_DIR="${1#--bin-dir=}"
      if [[ -z "$BIN_DIR" ]]; then
        echo "Error: --bin-dir requires a non-empty directory path." >&2
        usage >&2
        exit 2
      fi
      shift
      ;;
    --force)
      FORCE=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: Unknown argument '$1'." >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -z "$BIN_DIR" ]]; then
  echo "Error: --bin-dir <dir> is required (refusing to implicitly mutate /usr/local/bin or ~/.local/bin)." >&2
  usage >&2
  exit 2
fi

if ! command -v node >/dev/null 2>&1; then
  echo "Error: 'node' not found on PATH. Swarmloop requires Node.js >= 24." >&2
  exit 1
fi

NODE_VERSION="$(node -v 2>/dev/null || true)"
NODE_MAJOR="$(node -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || echo 0)"
if ! [[ "$NODE_MAJOR" =~ ^[0-9]+$ ]] || (( NODE_MAJOR < 24 )); then
  echo "Error: Swarmloop requires Node.js >= 24 (found ${NODE_VERSION:-unknown})." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
TARGET_ENTRY="${REPO_ROOT}/bin/swarmloop.ts"

if [[ ! -f "$TARGET_ENTRY" ]]; then
  echo "Error: Entrypoint not found at ${TARGET_ENTRY}." >&2
  exit 1
fi

if [[ ! -x "$TARGET_ENTRY" ]]; then
  chmod +x "$TARGET_ENTRY"
fi

mkdir -p "$BIN_DIR"
BIN_DIR_ABS="$(cd "$BIN_DIR" && pwd)"
LINK_PATH="${BIN_DIR_ABS}/swarmloop"

if [[ -e "$LINK_PATH" && ! -L "$LINK_PATH" ]]; then
  if [[ "$FORCE" -ne 1 ]]; then
    echo "Error: '${LINK_PATH}' already exists and is not a symlink. Re-run with --force to replace it." >&2
    exit 1
  fi
  rm -f "$LINK_PATH"
fi

ln -sfn "$TARGET_ENTRY" "$LINK_PATH"

echo "Installed swarmloop symlink:"
echo "  ${LINK_PATH} -> ${TARGET_ENTRY}"
echo "Verified Node.js: ${NODE_VERSION}"
echo ""

case ":${PATH:-}:" in
  *":${BIN_DIR_ABS}:"*)
    ;;
  *)
    echo "Note: '${BIN_DIR_ABS}' is not currently on your PATH. Add it or invoke '${LINK_PATH}' directly:"
    echo "  export PATH=\"${BIN_DIR_ABS}:\$PATH\""
    echo ""
    ;;
esac

echo "Next steps:"
echo "  swarmloop doctor"
echo "  swarmloop demo"
echo "  swarmloop up --profiles \"${REPO_ROOT}/examples/profiles/local-all.json\""
