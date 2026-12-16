#!/bin/sh
# Nakata CLI installer for macOS and Linux.
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/nakata-app/nakata/main/install.sh | sh
#   NAKATA_VERSION=v0.1.38 NAKATA_INSTALL_DIR=/usr/local/bin sh install.sh
set -eu

REPO="nakata-app/nakata"
INSTALL_DIR="${NAKATA_INSTALL_DIR:-$HOME/.local/bin}"

fail() {
  printf "error: %s\n" "$*" >&2
  exit 1
}

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || fail "required command not found: $1"
}

need_cmd curl
need_cmd tar
need_cmd uname

OS_RAW="$(uname -s)"
ARCH_RAW="$(uname -m)"

case "$OS_RAW" in
  Darwin) OS="darwin" ;;
  Linux)  OS="linux" ;;
  *) fail "unsupported OS '$OS_RAW'. Download manually from https://github.com/$REPO/releases" ;;
esac

case "$ARCH_RAW" in
  arm64|aarch64) ARCH="arm64" ;;
  x86_64|amd64)  ARCH="x64" ;;
  *) fail "unsupported architecture '$ARCH_RAW'. Download manually from https://github.com/$REPO/releases" ;;
esac

if [ -n "${NAKATA_VERSION:-}" ]; then
  case "$NAKATA_VERSION" in
    v*) TAG="$NAKATA_VERSION" ;;
    *)  TAG="v$NAKATA_VERSION" ;;
  esac
else
  LATEST_URL="$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/$REPO/releases/latest")" || fail "failed to resolve latest release"
  TAG="${LATEST_URL##*/}"
  [ -n "$TAG" ] && [ "$TAG" != "latest" ] || fail "could not determine latest tag from $LATEST_URL"
fi

ARCHIVE="nakata-${TAG}-${OS}-${ARCH}.tar.gz"
BASE_URL="https://github.com/$REPO/releases/download/$TAG"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT INT TERM

printf "Installing nakata %s (%s-%s)...\n" "$TAG" "$OS" "$ARCH"
curl -fsSL "$BASE_URL/$ARCHIVE" -o "$TMP_DIR/$ARCHIVE" || fail "failed to download $BASE_URL/$ARCHIVE"
curl -fsSL "$BASE_URL/SHA256SUMS.txt" -o "$TMP_DIR/SHA256SUMS.txt" || fail "failed to download SHA256SUMS.txt"

EXPECTED_SHA="$(awk -v file="$ARCHIVE" '$2 == file || $2 == ("*" file) { print $1; exit }' "$TMP_DIR/SHA256SUMS.txt")"
[ -n "$EXPECTED_SHA" ] || fail "checksum entry for $ARCHIVE not found in SHA256SUMS.txt"

if command -v shasum >/dev/null 2>&1; then
  ACTUAL_SHA="$(shasum -a 256 "$TMP_DIR/$ARCHIVE" | awk '{print $1}')"
elif command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_SHA="$(sha256sum "$TMP_DIR/$ARCHIVE" | awk '{print $1}')"
else
  fail "no SHA-256 verification tool found (need shasum or sha256sum)"
fi

[ "$ACTUAL_SHA" = "$EXPECTED_SHA" ] || fail "checksum verification failed for $ARCHIVE (expected $EXPECTED_SHA, got $ACTUAL_SHA)"

tar -xzf "$TMP_DIR/$ARCHIVE" -C "$TMP_DIR"
[ -f "$TMP_DIR/nakata" ] || fail "archive $ARCHIVE did not contain expected 'nakata' binary"

mkdir -p "$INSTALL_DIR"
chmod +x "$TMP_DIR/nakata"
mv -f "$TMP_DIR/nakata" "$INSTALL_DIR/nakata"

printf "Installed: %s\n" "$INSTALL_DIR/nakata"
"$INSTALL_DIR/nakata" --version

case ":${PATH}:" in
  *":$INSTALL_DIR:"*) ;;
  *)
    printf "\nAdd %s to your PATH to run 'nakata' from anywhere:\n" "$INSTALL_DIR"
    printf "  export PATH=\"%s:\$PATH\"\n" "$INSTALL_DIR"
    ;;
esac
