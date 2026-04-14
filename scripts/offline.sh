#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

if [ ! -f public/offline.html ]; then
  echo "public/offline.html missing"; exit 1
fi

if [ -f public/index.html ] && [ ! -f public/_app.html ]; then
  mv public/index.html public/_app.html
fi
cp public/offline.html public/index.html

echo "Swapped to offline page. Deploying..."
npx wrangler deploy
