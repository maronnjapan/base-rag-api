#!/usr/bin/env bash
#
# 認可サーバー、RAG の API、監視などの 5 つの Worker と、それらが使う Cloudflare のリソースを構築します。
# rag.config.ts で指定した資料も、検索できるように登録します。
#
#   ./setup.sh            はじめから順に実行します
#   ./setup.sh --dry-run  何も変えずに、行うことを表示します
#   ./setup.sh --help     使い方を表示します
#
# 手順の本体は scripts/production/steps/ に、共用する部品は scripts/production/lib.sh にあります。
# 端末から 1 回実行すれば、構築が済むまで進みます。値の入力や手での操作が必要な所では、
# 目的、開くページ、操作を表示し、入力されるか操作が済むのを待ってから、続きへ進みます。
# Cloudflare のアカウントは、Workers Paid を契約済みである前提です。契約しているかどうかは確かめません。
# 何度実行しても、同じ結果になります。すでにあるものは作り直しません。
#
# 終了コード
#   0: すべて済みました
#   1: エラーで止まりました
#   2: 必要な設定がありません（端末でない実行のとき）
#   3: 手作業が残っています
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/scripts/production" && pwd)"
# shellcheck source=scripts/production/lib.sh
source "$SCRIPT_DIR/lib.sh"
for step_file in "$SCRIPT_DIR"/steps/*.sh; do
  # shellcheck source=/dev/null
  source "$step_file"
done

# 手順の一覧です。「ID|見出し」の形で、実行する順に書きます。
# 手順の本体は、step_<ID のハイフンを下線に替えた名前> の関数です。
STEPS=(
  'prereq|必要なコマンドを確かめる'
  'settings|設定を確かめる'
  'signin|Cloudflare にサインインしているかを確かめる'
  'zone|ゾーンが有効かを確かめる'
  'd1|D1 データベースを作り、テーブルを作る'
  'queues|Queue を作る'
  'r2|監査記録を置く R2 バケットと、保持と削除のルールを作る'
  'vectorize|Vectorize のインデックスを作り、ベクトルを登録する'
  'ai-gateway|AI Gateway を作る'
  'turnstile|ログイン画面の Turnstile ウィジェットを作る'
  'secrets|シークレットを用意する'
  'alert-email|監視の通知メールを送れるようにする'
  'register|クライアントと最初の利用者を登録する'
  'waf|WAF のカスタムルールを置く'
  'rate-limit|WAF のレート制限ルールを置く'
  'deploy|5 つの Worker をデプロイする'
  'mtls|クライアント証明書を使う接続を用意する'
  'spend|利用額の通知を設定する'
  'verify|公開した URL の応答を確かめる'
  'summary|結果をまとめる'
)

# どの手順を実行するときにも、先に実行する手順です。あとの手順が使う値（設定、サインインの状態）を決めます。
BASE_STEPS=(prereq settings signin)

# --done で指定できる手作業の ID です。スクリプトから確かめられない手作業だけを並べています。
DONE_IDS=(r2-lock r2-lifecycle alert-email spend-alert budget-alert)

usage() {
  cat <<'USAGE'
使い方: ./setup.sh [オプション]

認可サーバー、RAG の API、監視などの 5 つの Worker と、それらが使う Cloudflare のリソースを構築します。
rag.config.ts で指定した資料も、検索できるように登録します。
Workers Paid を契約済みの Cloudflare アカウントで使います。契約しているかどうかは確かめません。
端末から 1 回実行すれば、構築が済むまで進みます。
値の入力や手での操作が必要な所では、案内を表示し、済むのを待ってから続きへ進みます。
途中でやめても、もう一度実行すると、済んでいる所を飛ばして続きから進みます。

オプション
  --dry-run       Cloudflare の設定も、設定ファイルと作業の記録も変えずに、行うことを表示します
  --list          手順の一覧を表示して終わります
  --step <ID>     その手順だけを実行します（準備の手順は、いつも先に実行します）
  --from <ID>     その手順から最後までを実行します
  --done <ID>     手作業を済ませたことを、スクリプトに伝えます。何回でも指定できます
  --yes           スクリプトが行う操作の確認に、すべて「はい」と答えます
  --help          この説明を表示します

設定
  設定は、リポジトリの直下の production.env に書きます。同じ名前の環境変数でも指定できます。
  項目の説明は scripts/production/production.env.example にあります。
  端末から実行したときは、足りない設定を質問し、答えを production.env に書きます。

  シークレットとパスワードは、production.env に書きません。環境変数で渡すか、端末で入力します。
    CLOUDFLARE_API_TOKEN           cf auth login を使わないときの API トークン
    RAG_SECRET_TYPESAFE_API_KEY    TypeSafe AI の API キー（検索先の選択と、資料が足りるかの判定に使います）
    RAG_SECRET_ANTHROPIC_API_KEY   Anthropic の API キー（回答の生成に Claude を使うときだけ必要です）
    RAG_FIRST_USER_PASSWORD        最初の利用者のパスワード
    RAG_SECRET_<名前>              ほかのシークレットに、自分で決めた値を使うとき（例: RAG_SECRET_ALERT_WEBHOOK_URL）

終了コード
  0  すべて済みました
  1  エラーで止まりました
  2  必要な設定がありません（端末でない実行のとき）
  3  手作業が残っています。表示された案内の操作を済ませてから、もう一度実行します

手順の説明と、手で操作する手順の一覧は docs/本番構成/02_構築の手順.md にあります。
このスクリプトで作ったものを消すときは、./destroy.sh を使います。
USAGE
}

parse_options "$@"

lib_init
ensure_tools
load_settings

if [[ $DRY_RUN -eq 1 ]]; then
  say '--dry-run で実行しています。Cloudflare の設定も、設定ファイルと作業の記録も変えません。'
fi
begin_record

run_steps step

if [[ ${#MANUAL_ITEMS[@]} -gt 0 ]]; then exit 3; fi
exit 0
