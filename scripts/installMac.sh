#!/bin/sh
# Builds the app from the working tree and puts it in /Applications. Run it again to update.
set -eu
cd "$(dirname "$0")/.."

name="DJ Mix.app"
target="/Applications/$name"
# Outside the project, so the dev server doesn't watch the build.
out="${TMPDIR:-/tmp}/djmix-package"

if pgrep -f "$target/Contents/MacOS/" >/dev/null; then
  echo "DJ Mix is open. Quit it, then run this again." >&2
  exit 1
fi

npm run typecheck
# A shell that says NODE_ENV=development would leave the developer parts in.
NODE_ENV=production npm run build
npx electron-builder --mac dir --publish never \
  -c.directories.output="$out" -c.electronDist=node_modules/electron/dist

built=$(ls -d "$out"/mac*/"$name")
codesign --verify --deep --strict "$built"
rsync -a --delete "$built/" "$target/"
codesign --verify --deep --strict "$target"
echo "Installed: $target"
