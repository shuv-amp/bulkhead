#!/bin/sh
# Rebuild the README figures in docs/assets: the header (one image) and three
# figures in light and dark, at 2x, each a card with its own ground.
# Needs python3, Node 22+ and a Chromium-based browser: Chrome, Chromium or
# Brave is found where it usually lives, or set BROWSER=/path/to/it.
# shoot.mjs measures every text line first and refuses an image where text
# leaves the padding, overlaps other text, or touches an arrow, bar or mark.
set -e
D=$(cd "$(dirname "$0")" && pwd)
B=${BROWSER:-}
if [ -z "$B" ]; then
  for c in "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
           "/Applications/Chromium.app/Contents/MacOS/Chromium" \
           "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" \
           google-chrome google-chrome-stable chromium chromium-browser brave-browser; do
    if [ -x "$c" ] || command -v "$c" >/dev/null 2>&1; then B=$c; break; fi
  done
fi
[ -n "$B" ] || { echo "no Chromium-based browser found; set BROWSER=/path/to/it" >&2; exit 1; }
python3 -I "$D/figures.py" | node "$D/shoot.mjs" "$B"
