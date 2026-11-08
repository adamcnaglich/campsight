#!/bin/sh
# Renders the Open Graph card(s) to 1200x630 PNGs with headless Chrome.
#   docs/og/render.sh        -> renders c.html (the shipped card) to apps/web/public/og.png
#   docs/og/render.sh a b c  -> renders each variant to docs/og/<name>.png for comparison
# Needs Google Chrome and the Cabin font installed locally.
set -e
cd "$(dirname "$0")"
CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
render() {
  "$CHROME" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=1 \
    --window-size=1200,630 --screenshot="$2" "file://$PWD/$1" >/dev/null 2>&1
  echo "wrote $2"
}
if [ $# -eq 0 ]; then
  render c.html "$PWD/../../apps/web/public/og.png"
else
  for v in "$@"; do render "$v.html" "$PWD/$v.png"; done
fi
