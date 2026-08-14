#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

echo "============================================"
echo "    PICO UE Helper - Build Extension"
echo "============================================"
echo

if ! command -v npm >/dev/null 2>&1; then
  export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
  if [ -s "$NVM_DIR/nvm.sh" ]; then
    # Load nvm in non-interactive shells so npm/node can be resolved.
    . "$NVM_DIR/nvm.sh"
  fi
fi

if ! command -v npm >/dev/null 2>&1; then
  echo "ERROR: npm not found"
  echo "Please install Node.js/npm first, then rerun this script."
  exit 1
fi

echo "[1/2] Installing dependencies..."
npm install

echo
echo "[2/2] Compiling and packaging VSIX..."
npm run package

echo
echo "============================================"
echo "Build successful! VSIX generated:"
echo "============================================"
find . -maxdepth 1 -name "*.vsix" -print | sort
echo
echo "============================================"
echo "Done in: $SCRIPT_DIR"
echo "============================================"
