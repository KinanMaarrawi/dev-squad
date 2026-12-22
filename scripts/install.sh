#!/bin/sh
# dev-squad 1-line cross-platform installer (Linux & macOS)
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/KinanMaarrawi/dev-squad/main/scripts/install.sh | sh
# Pin a version:
#   curl -fsSL https://raw.githubusercontent.com/KinanMaarrawi/dev-squad/main/scripts/install.sh | DEV_SQUAD_VERSION=v1.0.0 sh

set -eu

REPO="${DEV_SQUAD_REPO:-KinanMaarrawi/dev-squad}"
VERSION="${DEV_SQUAD_VERSION:-latest}"
INSTALL_DIR="${DEV_SQUAD_INSTALL_DIR:-$HOME/.local/share/dev-squad}"
LOCAL_TARBALL="${DEV_SQUAD_TARBALL:-}"

say() {
  printf '%s\n' "$*"
}

fail() {
  printf '\033[31m[dev-squad install error]\033[0m %s\n' "$*" >&2
  exit 1
}

find_node22() {
  for candidate in \
    "${NODE_BINARY:-}" \
    "$(command -v node 2>/dev/null || true)" \
    "/opt/homebrew/bin/node" \
    "/usr/local/bin/node" \
    "/usr/bin/node"
  do
    if [ -n "$candidate" ] && [ -x "$candidate" ]; then
      major="$("$candidate" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
      if [ "$major" -ge 22 ] 2>/dev/null; then
        printf '%s' "$candidate"
        return 0
      fi
    fi
  done
  return 1
}

download_file() {
  url="$1"
  dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$url" -o "$dest"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$dest" "$url"
  else
    fail "Neither curl nor wget is installed."
  fi
}

compute_sha256() {
  file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$file" | awk '{print $NF}'
  else
    printf ''
  fi
}

NODE_BIN="$(find_node22 || true)"
if [ -z "$NODE_BIN" ]; then
  fail "Node.js >= 22 is required (not found). Install Node 22+ first (e.g. 'brew install node', 'fnm install 22', or 'nvm install 22')."
fi

if ! command -v tmux >/dev/null 2>&1; then
  say "⚠ Note: 'tmux' was not found in PATH. Install tmux before launching sessions (e.g. 'brew install tmux', 'sudo apt install tmux', or 'sudo dnf install tmux')."
fi

TMP_WORK="$(mktemp -d 2>/dev/null || mktemp -d -t 'devsquad')"
cleanup() {
  rm -rf "$TMP_WORK"
}
trap cleanup EXIT INT TERM

TAR_FILE="$TMP_WORK/bundle.tar.gz"
SHA_FILE="$TMP_WORK/bundle.tar.gz.sha256"

if [ -n "$LOCAL_TARBALL" ]; then
  [ -f "$LOCAL_TARBALL" ] || fail "DEV_SQUAD_TARBALL not found: $LOCAL_TARBALL"
  cp "$LOCAL_TARBALL" "$TAR_FILE"
  if [ -f "${LOCAL_TARBALL}.sha256" ]; then
    cp "${LOCAL_TARBALL}.sha256" "$SHA_FILE"
  fi
else
  if [ "$VERSION" = "latest" ]; then
    BASE_URL="https://github.com/${REPO}/releases/latest/download"
    ASSET="dev-squad.tar.gz"
  else
    case "$VERSION" in
      v*) TAG="$VERSION" ;;
      *)  TAG="v$VERSION" ;;
    esac
    BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"
    ASSET="dev-squad-${TAG}.tar.gz"
  fi

  say "◆ Downloading dev-squad (${VERSION}) from ${REPO}..."
  download_file "${BASE_URL}/${ASSET}" "$TAR_FILE"
  if [ "${DEV_SQUAD_SKIP_CHECKSUM:-0}" = "1" ]; then
    download_file "${BASE_URL}/${ASSET}.sha256" "$SHA_FILE" || true
  else
    download_file "${BASE_URL}/${ASSET}.sha256" "$SHA_FILE"
  fi
fi

if [ -s "$SHA_FILE" ]; then
  EXPECTED_SHA="$(awk '{print $1}' "$SHA_FILE")"
  ACTUAL_SHA="$(compute_sha256 "$TAR_FILE")"
  if [ -z "$ACTUAL_SHA" ]; then
    if [ "${DEV_SQUAD_SKIP_CHECKSUM:-0}" = "1" ]; then
      say "⚠ Skipping SHA-256 verification (no sha256sum/shasum/openssl found)."
    else
      fail "Cannot verify SHA-256 checksum (install sha256sum, shasum, or openssl)."
    fi
  elif [ "$EXPECTED_SHA" != "$ACTUAL_SHA" ]; then
    fail "SHA-256 checksum mismatch! Expected ${EXPECTED_SHA}, got ${ACTUAL_SHA}."
  else
    say "✓ Verified SHA-256 checksum (${ACTUAL_SHA%"${ACTUAL_SHA#????????????}"}…)"
  fi
elif [ -z "$LOCAL_TARBALL" ] && [ "${DEV_SQUAD_SKIP_CHECKSUM:-0}" != "1" ]; then
  fail "Checksum file missing or empty for downloaded release archive."
fi

EXTRACT_DIR="$TMP_WORK/extracted"
mkdir -p "$EXTRACT_DIR"
tar -xzf "$TAR_FILE" -C "$EXTRACT_DIR"

[ -d "$EXTRACT_DIR/dev-squad" ] || fail "Archive missing top-level dev-squad/ directory."

if [ -z "$INSTALL_DIR" ] || [ "$INSTALL_DIR" = "/" ] || [ "$INSTALL_DIR" = "$HOME" ]; then
  fail "Unsafe DEV_SQUAD_INSTALL_DIR: '${INSTALL_DIR}'"
fi

if [ -e "$INSTALL_DIR/.git" ]; then
  fail "Refusing to overwrite git checkout at ${INSTALL_DIR}. Update via 'git -C \"${INSTALL_DIR}\" pull && npm --prefix \"${INSTALL_DIR}\" run install:global', or set DEV_SQUAD_INSTALL_DIR."
fi

if [ -d "$INSTALL_DIR" ] && [ -n "$(ls -A "$INSTALL_DIR" 2>/dev/null || true)" ]; then
  if [ ! -f "$INSTALL_DIR/dist/src/cli/index.js" ] && ! grep -q '"name"[[:space:]]*:[[:space:]]*"dev-squad"' "$INSTALL_DIR/package.json" 2>/dev/null; then
    fail "Refusing to overwrite existing non-dev-squad directory: ${INSTALL_DIR}"
  fi
fi

mkdir -p "$(dirname "$INSTALL_DIR")"
rm -rf "$INSTALL_DIR"
mv "$EXTRACT_DIR/dev-squad" "$INSTALL_DIR"

NODE_BINARY="$NODE_BIN" "$NODE_BIN" "$INSTALL_DIR/scripts/install.mjs"

case ":${PATH}:" in
  *":$HOME/.local/bin:"*) ;;
  *)
    say ""
    say "⚠ Add ~/.local/bin to your PATH if not already configured:"
    say "    export PATH=\"\$HOME/.local/bin:\$PATH\""
    ;;
esac

say ""
say "✓ dev-squad installed to ${INSTALL_DIR}"
say "  Run 'dev-squad doctor' to verify or 'dev-squad demo' to launch immediately!"
