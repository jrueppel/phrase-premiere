#!/bin/sh
# Copy the shared modules into the UXP plugin (UXP can only load files inside the plugin folder).
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$ROOT/uxp-plugin/lib"
for f in phrase-client.js languages.js; do
  cp "$ROOT/shared/$f" "$ROOT/uxp-plugin/lib/$f"
done
echo "Synced shared/{phrase-client,languages}.js -> uxp-plugin/lib/"
