#!/bin/sh
# One-time setup for the desktop "Identify music" (Shazam) feature. No API key.
# Creates a Python venv with shazamio and installs the identify helper where the
# app's identify_music command looks for it. Requires python3 and ffmpeg.
set -e
VENV="$HOME/.nakata/music-venv"
DEST="$HOME/.nakata/music"
HERE="$(cd "$(dirname "$0")" && pwd)"
command -v ffmpeg >/dev/null 2>&1 || { echo "ffmpeg is required (brew install ffmpeg)"; exit 1; }
python3 -m venv "$VENV"
"$VENV/bin/pip" install -q --disable-pip-version-check shazamio
mkdir -p "$DEST"
cp "$HERE/music/identify.py" "$DEST/identify.py"
echo "Music identify ready: $VENV + $DEST/identify.py"
