#!/usr/bin/env bash
# 初期セットアップ (SPEC §10)。再実行しても、作成済みの Index と秘密値のファイルは変更しない。
set -euo pipefail
cd "$(dirname "$0")"

pnpm install --frozen-lockfile
pnpm exec wrangler whoami --json >/dev/null 2>&1 || pnpm exec wrangler login
node app/scripts/setup.ts

# 秘密値を書くファイルの雛形。RAG_API_KEY にはランダムな値を入れておく。
umask 077
[ -f .env ] || printf 'WORKERS_AI_ACCOUNT_ID=\nWORKERS_AI_API_TOKEN=\n' > .env
[ -f .dev.vars ] || printf 'AI_GATEWAY_API_KEY=\nANTHROPIC_API_KEY=\nRAG_API_KEY=%s\n' \
  "$(node -p 'require("node:crypto").randomBytes(32).toString("base64url")')" > .dev.vars
