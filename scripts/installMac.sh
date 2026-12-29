#!/bin/sh
# Builds the app from the last commit and puts it in /Applications. Run it again to update.
# Uncommitted changes stay out: several people work in this checkout, and half-finished work
# must not reach the app that plays the set.
# `sh scripts/installMac.sh --build-only` stops before touching /Applications.
set -eu
cd "$(dirname "$0")/.."

name="DJ Mix.app"
target="/Applications/$name"
build_only=${1:-}

if [ "$build_only" != "--build-only" ] && pgrep -f "$target/Contents/MacOS/" >/dev/null; then
  echo "DJ Mix is open. Quit it, then run this again." >&2
  exit 1
fi

echo "Building $(git log -1 --format='%h %s')"
left_out=$(git status --porcelain | wc -l | tr -d ' ')
[ "$left_out" = 0 ] || echo "Left out: $left_out uncommitted files"

# Outside the project, so the dev server doesn't watch the build.
work=$(mktemp -d "${TMPDIR:-/tmp}/djmix-build.XXXXXX")
git archive HEAD | tar -x -C "$work"
# A clone, not a link: behind a link the packager misses what the libraries need themselves.
cp -Rc node_modules "$work/node_modules"
cd "$work"

npm run typecheck
# A shell that says NODE_ENV=development would leave the developer parts in.
NODE_ENV=production npm run build
npx electron-builder --mac dir --publish never \
  -c.directories.output="$work/package" -c.electronDist=node_modules/electron/dist

built=$(ls -d "$work"/package/mac*/"$name")
codesign --verify --deep --strict "$built"
if [ "$build_only" = "--build-only" ]; then
  echo "Built: $built"
  exit 0
fi
rsync -a --delete "$built/" "$target/"
codesign --verify --deep --strict "$target"
echo "Installed: $target"
