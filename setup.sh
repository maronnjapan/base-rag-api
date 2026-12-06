#!/usr/bin/env bash
set -euo pipefail

export RAG_INVOKED_FROM="$PWD"
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
command -v git >/dev/null || { echo 'Git が必要です。' >&2; exit 1; }
if ! command -v node >/dev/null || ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 18) ? 0 : 1)'; then
  echo 'Node.js 22.18 以降が必要です。' >&2
  exit 1
fi

manager=$(node -p 'require("./package.json").packageManager')
if command -v pnpm >/dev/null && [[ $(pnpm --version) == "${manager#pnpm@}" ]]; then
  pnpm install --frozen-lockfile --prod=false
else
  npx --yes "$manager" install --frozen-lockfile --prod=false
fi
exec node app/scripts/setup.ts "$@"
