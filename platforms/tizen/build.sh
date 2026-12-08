#!/bin/sh
# Stage Kick TV for Samsung (Tizen) TVs in dist/tizen: the shared app, the shared
# service (service.js) with its Tizen wrapper, and config.xml in place of webOS's
# appinfo.json. Given a Tizen Studio security profile (a Samsung certificate), it
# then signs and packs that folder into a .wgt.
#
#   platforms/tizen/build.sh              stage only
#   platforms/tizen/build.sh <profile>    stage, then package with that profile
#
# TIZEN_CLI overrides where the tizen command is (default: Tizen Studio's).
set -eu
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT="$ROOT/dist/tizen"
TIZEN="${TIZEN_CLI:-$HOME/tizen-studio/tools/ide/bin/tizen}"
PROFILE="${1:-}"

rm -rf "$OUT"
mkdir -p "$OUT/service"
(cd "$ROOT/app" && tar cf - --exclude .DS_Store --exclude appinfo.json .) | (cd "$OUT" && tar xf -)
cp "$ROOT/platforms/tizen/config.xml" "$OUT/config.xml"
cp "$ROOT/services/com.barisahmet.kicktv.service/service.js" "$OUT/service/service.js"
cp "$ROOT/platforms/tizen/service/index.js" "$OUT/service/index.js"
echo "Staged $OUT"

if [ -n "$PROFILE" ]; then
  rm -f "$ROOT/dist/KickTV.wgt"
  "$TIZEN" package -t wgt -s "$PROFILE" -- "$OUT"
  # The CLI names it after config.xml's <name> ("Kick TV.wgt"); a name without a
  # space is easier to hand to install commands.
  mv "$OUT"/*.wgt "$ROOT/dist/KickTV.wgt"
  echo "Packaged $ROOT/dist/KickTV.wgt"
fi
