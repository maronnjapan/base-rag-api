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
USAGE
}

step_id_of() { printf '%s' "${1%%|*}"; }
step_title_of() { printf '%s' "${1#*|}"; }

step_exists() {
  local entry
  for entry in "${STEPS[@]}"; do
    if [[ "$(step_id_of "$entry")" == "$1" ]]; then return 0; fi
  done
  return 1
}

list_steps() {
  local entry number=1
  say '手順の一覧（上から順に実行します）'
  for entry in "${STEPS[@]}"; do
    printf '  %2d. %-12s %s\n' "$number" "$(step_id_of "$entry")" "$(step_title_of "$entry")"
    number=$((number + 1))
  done
}

in_list() {
  local wanted="$1" item
  shift
  for item in "$@"; do
    if [[ "$item" == "$wanted" ]]; then return 0; fi
  done
  return 1
}

ONLY_STEP=''
FROM_STEP=''
declare -a MARK_DONE=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --yes | -y) ASSUME_YES=1 ;;
    --list)
      list_steps
      exit 0
      ;;
    --help | -h)
      usage
      exit 0
      ;;
    --step | --from | --done)
      if [[ $# -lt 2 ]]; then
        problem "$1 には、ID を続けて指定してください。"
        exit 1
      fi
      case "$1" in
        --step) ONLY_STEP="$2" ;;
        --from) FROM_STEP="$2" ;;
        --done) MARK_DONE+=("$2") ;;
      esac
      shift
      ;;
    *)
      problem "分からないオプションです: $1"
      usage >&2
      exit 1
      ;;
  esac
  shift
done

if [[ -n "$ONLY_STEP" && -n "$FROM_STEP" ]]; then
  problem '--step と --from は、どちらか片方だけを指定してください。'
  exit 1
fi
for wanted in "$ONLY_STEP" "$FROM_STEP"; do
  if [[ -n "$wanted" ]] && ! step_exists "$wanted"; then
    problem "手順の ID が違います: $wanted"
    list_steps >&2
    exit 1
  fi
done
for wanted in "${MARK_DONE[@]}"; do
  if ! in_list "$wanted" "${DONE_IDS[@]}"; then
    problem "--done に指定できない ID です: $wanted"
    printf '  指定できる ID: %s\n' "${DONE_IDS[*]}" >&2
    printf '  ほかの手作業は、スクリプトが Cloudflare に問い合わせて確かめます。\n' >&2
    exit 1
  fi
done

lib_init
ensure_tools
load_settings

if [[ $DRY_RUN -eq 1 ]]; then
  say '--dry-run で実行しています。Cloudflare の設定も、設定ファイルと作業の記録も変えません。'
fi

# その手順を、今回の実行で行うかどうかを返します。
should_run() {
  local id="$1"
  if in_list "$id" "${BASE_STEPS[@]}" || [[ "$id" == summary ]]; then return 0; fi
  if [[ -n "$ONLY_STEP" ]]; then
    [[ "$id" == "$ONLY_STEP" ]]
    return
  fi
  if [[ -n "$FROM_STEP" ]]; then
    [[ $REACHED_FROM -eq 1 ]]
    return
  fi
  return 0
}

REACHED_FROM=0
STEP_NUMBER=0
for entry in "${STEPS[@]}"; do
  id="$(step_id_of "$entry")"
  STEP_NUMBER=$((STEP_NUMBER + 1))
  if [[ "$id" == "$FROM_STEP" ]]; then REACHED_FROM=1; fi
  if ! should_run "$id"; then continue; fi

  CURRENT_STEP="$id"
  say ''
  say "[$STEP_NUMBER/${#STEPS[@]}] $(step_title_of "$entry")（$id）"
  "step_${id//-/_}"

  # 設定を読み終えたら、--done で伝えられた手作業を記録します。
  if [[ "$id" == settings ]]; then
    for wanted in "${MARK_DONE[@]}"; do
      manual_mark_done "$wanted"
      note "手作業 $wanted を、済んだものとして記録しました。"
    done
  fi
done
CURRENT_STEP=''

if [[ ${#MANUAL_ITEMS[@]} -gt 0 ]]; then exit 3; fi
exit 0
