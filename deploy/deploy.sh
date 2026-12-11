#!/usr/bin/env bash
# First-time + update deploy on Ubuntu/Debian. Run from the repo root.
set -euo pipefail
command -v pm2 >/dev/null || sudo npm i -g pm2
[ -f .env ] || { echo "Create .env first (cp .env.example .env and edit)"; exit 1; }
npm ci --omit=dev
mkdir -p logs uploads public/results
pm2 startOrReload ecosystem.config.cjs --update-env
pm2 save
echo "For boot persistence run once:  pm2 startup   (and run the command it prints)"
