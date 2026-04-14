#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

if [ ! -f public/_app.html ]; then
  echo "public/_app.html missing — nothing to restore"; exit 1
fi
mv public/_app.html public/index.html

echo "Restored live app. Deploying..."
npx wrangler deploy
