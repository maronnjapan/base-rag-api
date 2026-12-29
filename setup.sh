#!/usr/bin/env bash
# 開発用の API を、依存の導入からデプロイと応答の確認まで続けて用意する (SPEC §10)。
# 値の入力が要る所では、取得のしかたを表示して入力を待つ。何度実行しても、済んでいる作業はやり直さない。
set -euo pipefail
cd "$(dirname "$0")"

usage() {
  cat <<'USAGE'
使い方: ./setup.sh [オプション]

rag.config.ts の設定で資料を登録し、質問に答える API を Cloudflare にデプロイします。
途中で API キーなどが必要になると、取得のしかたを表示し、入力を受け取ってから続きへ進みます。
何度実行してもかまいません。済んでいる作業と、入力した値はそのまま使います。

オプション
  --no-deploy   資料の登録までを行い、Worker をデプロイしません（手元で wrangler dev を使うとき）
  --help        この説明を表示します

端末から実行できないときは、次の環境変数で値を渡します。
  CLOUDFLARE_API_TOKEN、CLOUDFLARE_ACCOUNT_ID、AI_GATEWAY_API_KEY、ANTHROPIC_API_KEY

本番用の構成（認証、予算の管理、監査記録、監視）を構築するスクリプトは scripts/production/setup.sh です。
USAGE
}

for option in "$@"; do
  case "$option" in
    --help | -h) usage; exit 0 ;;
    --no-deploy) ;;
    *) printf '分からないオプションです: %s\n\n' "$option" >&2; usage >&2; exit 1 ;;
  esac
done

# 足りないコマンドの入れ方を表示して、入れ終わるのを待つ。端末でなければ止まる。
require() {
  local label="$1" page="$2" check="$3"
  until eval "$check" >/dev/null 2>&1; do
    printf '%s が必要です。次のページの手順で入れてください: %s\n' "$label" "$page" >&2
    [ -t 0 ] || exit 1
    read -r -p '入れ終わったら Enter キーを押してください（やめるときは Ctrl+C）: ' _ || exit 1
    hash -r
  done
}
require 'Node.js 22.18 以上' https://nodejs.org/ \
  "node -e 'const [a, b] = process.versions.node.split(\".\"); process.exit(a > 22 || (a == 22 && b >= 18) ? 0 : 1)'"
require Git https://git-scm.com/downloads 'git --version'

# pnpm が無ければ、package.json の packageManager に書いたバージョンを npx で使う。
if command -v pnpm >/dev/null 2>&1; then
  pnpm install --frozen-lockfile
else
  npx -y "$(node -p 'require("./package.json").packageManager')" install --frozen-lockfile
fi
exec node app/scripts/setup.ts "$@"
