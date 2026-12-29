#!/usr/bin/env bash
#
# 公開したあとの運用の指示を、管理用の Queue に送ります。
#
#   bash scripts/production/control.sh stop --scope intake --reason '調査のため'
#   bash scripts/production/control.sh --help
#
# state Worker には、外から届く URL がありません。指示は、この Queue だけで受け付けます。
# 指示は、state Worker が受け取って台帳に伝えます。結果は、監査記録と state Worker のログに残ります。
#
# 終了コード
#   0: 指示を送りました（--dry-run のときは、送る内容を表示しました）
#   1: エラーで止まりました
#   2: 指定が足りないか、正しくありません
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "$SCRIPT_DIR/lib.sh"

usage() {
  cat <<'USAGE'
使い方: bash scripts/production/control.sh <指示> [オプション]

公開したあとの運用の指示を、管理用の Queue に送ります。
指示は state Worker が受け取り、台帳に伝えます。届くまでに、数秒かかることがあります。

指示
  stop              受付か、モデルの呼び出しを止めます
  resume            止めた受付か、モデルの呼び出しを再開します
  resolve-unknown   費用が不明の質問を、確かめた金額で精算します
  resend-audit      受け取りの確認が届いていない監査記録を、送り直します

stop と resume のオプション
  --scope <対象>        intake（質問の受付）か、model:<モデルの名前>（そのモデルの呼び出し）
                        モデルの名前は、検索先の選択と判定が jev-latest です。
                        回答の生成は、rag.config.ts の llm に書いた名前です
  --reason <理由>       止める理由。stop では必ず指定します。監査記録に残ります
  --ledgers <台帳>      all（既定）か、A,B のようにコンマで区切った台帳の名前

resolve-unknown のオプション
  --ledger <台帳>            A、B、C、D のどれか
  --operation <予約の ID>    op_ で始まる ID。通知と監査記録に書かれています
  --amount-microusd <金額>   確かめた金額（マイクロ USD。1 USD は 1,000,000）。省くと、予約した金額の全額で精算します

resend-audit のオプション
  --ledgers <台帳>      all（既定）か、A,B のようにコンマで区切った台帳の名前

共通のオプション
  --operator <名前>   指示を出した人の名前。監査記録に残ります。省くと、環境変数 RAG_OPERATOR か USER を使います
  --dry-run           送る内容を表示するだけで、送りません
  --yes               確認の質問に「はい」と答えます。端末でない実行では、必ず指定します
  --help              この説明を表示します

例
  受付を止める:
    bash scripts/production/control.sh stop --scope intake --reason '費用の急増を調べるため'
  Claude の呼び出しを止める:
    bash scripts/production/control.sh stop --scope model:claude-sonnet-4-6 --reason 'Claude の障害'
  台帳 A と B だけ、モデルの呼び出しを止める:
    bash scripts/production/control.sh stop --scope 'model:@cf/openai/gpt-oss-20b' --ledgers A,B --reason 'モデルの障害'
  受付を再開する:
    bash scripts/production/control.sh resume --scope intake
  費用が不明の質問を、1,800 マイクロ USD で精算する:
    bash scripts/production/control.sh resolve-unknown --ledger A --operation op_xxxx --amount-microusd 1800

結果の確かめ方は docs/本番構成/03_運用の操作.md にあります。
USAGE
}

bad_usage() {
  problem "$1"
  printf '  使い方は、次のコマンドで確かめられます: bash %s --help\n' "$(quote_args "$SCRIPT_DIR/control.sh")" >&2
  exit 2
}

COMMAND=''
SCOPE=''
REASON=''
LEDGERS=''
LEDGER=''
OPERATION=''
AMOUNT=''
OPERATOR="${RAG_OPERATOR:-${USER:-}}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --help | -h)
      usage
      exit 0
      ;;
    --dry-run) DRY_RUN=1 ;;
    --yes | -y) ASSUME_YES=1 ;;
    --scope | --reason | --ledgers | --ledger | --operation | --amount-microusd | --operator)
      if [[ $# -lt 2 ]]; then bad_usage "$1 には、値を続けて指定してください。"; fi
      case "$1" in
        --scope) SCOPE="$2" ;;
        --reason) REASON="$2" ;;
        --ledgers) LEDGERS="$2" ;;
        --ledger) LEDGER="$2" ;;
        --operation) OPERATION="$2" ;;
        --amount-microusd) AMOUNT="$2" ;;
        --operator) OPERATOR="$2" ;;
      esac
      shift
      ;;
    -*) bad_usage "分からないオプションです: $1" ;;
    *)
      if [[ -n "$COMMAND" ]]; then bad_usage "指示は 1 つだけ指定してください: $1"; fi
      COMMAND="$1"
      ;;
  esac
  shift
done

if [[ -z "$COMMAND" ]]; then
  usage >&2
  exit 2
fi
if [[ -z "$OPERATOR" ]]; then
  bad_usage '指示を出した人の名前がありません。--operator か、環境変数 RAG_OPERATOR で指定してください。'
fi
if [[ -n "$AMOUNT" && ! "$AMOUNT" =~ ^[0-9]+$ ]]; then
  bad_usage '金額（--amount-microusd）は、0 以上の整数（マイクロ USD）で指定してください。'
fi

# 指示ごとに、使うオプションだけを渡します。ほかのオプションが指定されていたら、取り違えを防ぐために止まります。
reject_options() {
  local name
  for name in "$@"; do
    case "$name" in
      scope) [[ -z "$SCOPE" ]] || bad_usage "$COMMAND では、--scope を使えません。" ;;
      reason) [[ -z "$REASON" ]] || bad_usage "$COMMAND では、--reason を使えません。" ;;
      ledgers) [[ -z "$LEDGERS" ]] || bad_usage "$COMMAND では、--ledgers を使えません。--ledger で台帳を 1 つ指定してください。" ;;
      ledger) [[ -z "$LEDGER" ]] || bad_usage "$COMMAND では、--ledger を使えません。--ledgers で指定してください。" ;;
      operation) [[ -z "$OPERATION" ]] || bad_usage "$COMMAND では、--operation を使えません。" ;;
      amount) [[ -z "$AMOUNT" ]] || bad_usage "$COMMAND では、--amount-microusd を使えません。" ;;
    esac
  done
}

case "$COMMAND" in
  stop)
    reject_options ledger operation amount
    [[ -n "$SCOPE" ]] || bad_usage 'stop には、--scope で止める対象を指定してください（intake か model:<モデルの名前>）。'
    [[ -n "$REASON" ]] || bad_usage 'stop には、--reason で止める理由を指定してください。'
    ;;
  resume)
    reject_options reason ledger operation amount
    [[ -n "$SCOPE" ]] || bad_usage 'resume には、--scope で再開する対象を指定してください（intake か model:<モデルの名前>）。'
    ;;
  resolve-unknown)
    reject_options scope reason ledgers
    [[ -n "$LEDGER" ]] || bad_usage 'resolve-unknown には、--ledger で台帳を指定してください。'
    [[ -n "$OPERATION" ]] || bad_usage 'resolve-unknown には、--operation で予約の ID を指定してください。'
    ;;
  resend-audit)
    reject_options scope reason ledger operation amount
    ;;
  *) bad_usage "分からない指示です: $COMMAND" ;;
esac

lib_init
load_settings
[[ -n "$(setting RAG_ZONE)" ]] || die "設定ファイルに RAG_ZONE がありません: $ENV_FILE" '構築に使った production.env がある場所で実行してください。'
load_stack

# 指示を組み立てて、state Worker と同じ関数で確かめます。値は、環境変数で Node.js に渡します。
REQUEST_BODY="$(
  CTL_COMMAND="$COMMAND" CTL_SCOPE="$SCOPE" CTL_REASON="$REASON" CTL_LEDGERS="${LEDGERS:-all}" CTL_LEDGER="$LEDGER" \
    CTL_OPERATION="$OPERATION" CTL_AMOUNT="$AMOUNT" CTL_OPERATOR="$OPERATOR" \
    node -e '
const env = process.env
const ledgers = env.CTL_LEDGERS === "all" ? "all" : env.CTL_LEDGERS.split(",").map(name => name.trim()).filter(Boolean)
const messages = {
  stop: () => ({ command: "stop", ledgers, scope: env.CTL_SCOPE, reason: env.CTL_REASON, operator: env.CTL_OPERATOR }),
  resume: () => ({ command: "resume", ledgers, scope: env.CTL_SCOPE, operator: env.CTL_OPERATOR }),
  "resolve-unknown": () => ({
    command: "resolve_unknown",
    ledger: env.CTL_LEDGER,
    operationId: env.CTL_OPERATION,
    ...(env.CTL_AMOUNT === "" ? {} : { amountMicroUsd: Number(env.CTL_AMOUNT) }),
    operator: env.CTL_OPERATOR,
  }),
  "resend-audit": () => ({ command: "resend_audit", ledgers, operator: env.CTL_OPERATOR }),
}
process.stdout.write(JSON.stringify(messages[env.CTL_COMMAND]()))' |
    run_ts "$HELPERS_DIR/control-message.mjs" "$REPO_ROOT"
)" || exit 2

say '送る指示'
note "$(json_query "$REQUEST_BODY" 'JSON.stringify(d.body)')"
note "送り先: 管理用の Queue $CONTROL_QUEUE"

if cf_signed_in; then CF_SIGNED_IN=1; fi
if [[ $CF_SIGNED_IN -eq 0 && $DRY_RUN -eq 0 ]]; then
  die 'Cloudflare にサインインしていません。' \
    "次のコマンドでサインインするか、環境変数 CLOUDFLARE_API_TOKEN に API トークンを入れてください: $(quote_args "$CF_BIN") auth login"
fi
if [[ -n "$(setting CLOUDFLARE_ACCOUNT_ID)" ]]; then export CLOUDFLARE_ACCOUNT_ID; fi

# Queue は、名前ではなく ID で指定します。構築のときに記録した ID を使い、なければ Cloudflare に問い合わせます。
QUEUE_ID="$(known_id queue.control lookup_queue_id "$CONTROL_QUEUE")"
if [[ -z "$QUEUE_ID" ]]; then
  if [[ $DRY_RUN -eq 1 ]]; then
    QUEUE_ID="<$CONTROL_QUEUE の ID>"
  else
    die "管理用の Queue $CONTROL_QUEUE が見つかりません。" '構築が済んでいるかを確かめてください。'
  fi
fi

if [[ $DRY_RUN -eq 0 ]] && ! confirm 'この指示を送りますか'; then
  if [[ $INTERACTIVE -eq 1 ]]; then
    say '送りませんでした。'
    exit 0
  fi
  die '端末でない実行では、確認の質問ができません。' '内容を確かめたうえで、--yes を付けて実行してください。'
fi

cf_change queues messages push "$QUEUE_ID" --body "$REQUEST_BODY"
if [[ $DRY_RUN -eq 1 ]]; then exit 0; fi

say '指示を送りました。'
note 'state Worker が受け取ると、ログに control.applied が残ります。形の誤りで捨てられたときは control.invalid、台帳に伝えられなかったときは control.failed が残ります。'
case "$COMMAND" in
  stop) note '台帳が止まると、監査記録に admin.stop_set が残り、Monitor Worker から通知が届きます。' ;;
  resume) note '台帳が再開すると、監査記録に admin.stop_cleared が残ります。' ;;
  resolve-unknown) note '精算されると、監査記録に quota.settled が残ります。' ;;
  resend-audit) note '送り直された記録が保存されると、監査の滞留の通知が解消します。' ;;
esac
note '確かめ方は docs/本番構成/03_運用の操作.md にあります。'
