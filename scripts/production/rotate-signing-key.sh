#!/usr/bin/env bash
#
# 認可サーバーの署名鍵を、サービスを止めずに入れ替えます。
#
#   bash scripts/production/rotate-signing-key.sh status
#   bash scripts/production/rotate-signing-key.sh add
#   bash scripts/production/rotate-signing-key.sh promote
#   bash scripts/production/rotate-signing-key.sh retire
#
# 入れ替えは、add、promote、retire の順に 3 回に分けて行います。
# どの段階でも、鍵を書き換えたあとに setup.sh で Auth Worker と API Worker をデプロイし直します。
#
# 終了コード
#   0: 済みました
#   1: エラーで止まりました（順が違うとき、待ち時間が足りないときを含みます）
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "$SCRIPT_DIR/lib.sh"

usage() {
  cat <<'USAGE'
使い方: bash scripts/production/rotate-signing-key.sh <段階> [オプション]

認可サーバーがトークンに署名する鍵を、サービスを止めずに入れ替えます。
次の順に、3 回に分けて実行します。

段階
  status    今の鍵の一覧と、入れ替えの段階を表示します。何も変えません
  add       新しい鍵を作り、公開鍵を API Worker と JWKS に配ります。署名は、前の鍵のままです
  promote   署名に使う鍵を、新しい鍵に替えます。前の鍵で署名したトークンは、期限が切れるまで使えます
  retire    前の鍵を外します。promote のデプロイから 10 分以上たってから実行します

オプション
  --dry-run   行うことを表示するだけで、鍵もデプロイも変えません
  --force     順と待ち時間の確認を省きます。確認を省くと、発行済みのトークンが使えなくなることがあります
  --help      この説明を表示します

add、promote、retire は、鍵を書き換えたあとに、次の 2 つを続けて実行します。
  bash scripts/production/setup.sh --step secrets   公開鍵を production.env に書きます
  bash scripts/production/setup.sh --step deploy    Auth Worker と API Worker をデプロイし直します
デプロイが失敗したときは、原因を直してから、同じ段階をもう一度実行してください。鍵は作り直されません。

手順の説明は docs/本番構成/03_運用の操作.md にあります。
USAGE
}

PHASE=''
FORCE=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --help | -h)
      usage
      exit 0
      ;;
    --dry-run) DRY_RUN=1 ;;
    --force) FORCE=1 ;;
    status | add | promote | retire)
      if [[ -n "$PHASE" ]]; then
        problem '段階は 1 つだけ指定してください。'
        exit 1
      fi
      PHASE="$1"
      ;;
    *)
      problem "分からない指定です: $1"
      usage >&2
      exit 1
      ;;
  esac
  shift
done
if [[ -z "$PHASE" ]]; then
  usage >&2
  exit 1
fi

lib_init
# 設定（production.env）は、ここでは読み込みません。読み込むと、今の公開鍵が環境変数になり、
# このあとに実行する setup.sh が、書き換えた production.env ではなく、古い環境変数の値を使ってしまいます。

[[ -f "$SECRETS_FILE" ]] || die "シークレットの保管ファイルがありません: $SECRETS_FILE" \
  '構築に使った .production/ がある場所で実行してください。控えから戻すときは、secrets.json をこの場所に置きます。'

rotation() {
  node "$HELPERS_DIR/signing-rotation.mjs" "$@" "$SECRETS_FILE" "$STATE_FILE"
}

# 鍵の一覧を表示します。表示するのは、鍵の ID（kid）、方式（alg）、役割だけです。
show_keys() {
  json_query "$1" 'd.keys.map(key => `  ${key.role === "signing" ? "署名に使う鍵" : "公開だけの鍵"}  ${key.alg}  ${key.kid}`).join("\n")'
  printf '\n'
}

phase_text() {
  case "$1" in
    idle) printf '入れ替えは行っていません' ;;
    added) printf 'add まで済んでいます。次は promote です' ;;
    promoted) printf 'promote まで済んでいます。次は retire です' ;;
    *) printf '%s' "$1" ;;
  esac
}

STATUS_JSON="$(rotation status)" || exit 1
CURRENT_PHASE="$(json_query "$STATUS_JSON" 'd.phase')"
DEPLOYED_AT="$(json_query "$STATUS_JSON" 'd.deployedAt')"

if [[ "$PHASE" == status ]]; then
  say "入れ替えの段階: $(phase_text "$CURRENT_PHASE")"
  if [[ "$CURRENT_PHASE" != idle ]]; then
    if [[ -n "$DEPLOYED_AT" ]]; then note "この段階のデプロイが済んだ時刻（UTC）: $DEPLOYED_AT"; else note 'この段階のデプロイは、まだ済んでいません。同じ段階をもう一度実行してください。'; fi
  fi
  say '鍵の一覧'
  show_keys "$STATUS_JSON"
  exit 0
fi

# 同じ段階をもう一度実行したときは、鍵を書き換えずに、デプロイだけをやり直します。
#   added の段階で add、promoted の段階で promote を実行したときが、これに当たります。
REDEPLOY_ONLY=0
if [[ ("$PHASE" == add && "$CURRENT_PHASE" == added) || ("$PHASE" == promote && "$CURRENT_PHASE" == promoted) ]]; then
  REDEPLOY_ONLY=1
  if [[ -n "$DEPLOYED_AT" ]]; then
    say "$PHASE は、デプロイまで済んでいます（$DEPLOYED_AT）。$(phase_text "$CURRENT_PHASE")。"
    exit 0
  fi
  say "$PHASE の鍵の書き換えは済んでいます。デプロイをやり直します。"
fi

if [[ $DRY_RUN -eq 1 ]]; then
  say "--dry-run なので、鍵もデプロイも変えません。今の段階: $(phase_text "$CURRENT_PHASE")"
  case "$PHASE" in
    add) note '新しい鍵（ES256 と RS256）を作り、保管ファイルの鍵の末尾に足します。署名に使う鍵は変わりません。' ;;
    promote) note '足した鍵を、保管ファイルの鍵の先頭に移します。新しいトークンは、新しい鍵で署名されます。' ;;
    retire) note '前の鍵を、保管ファイルから外します。' ;;
  esac
  note "そのあと、次の 2 つを実行します。"
  note "  $SETUP_COMMAND --step secrets"
  note "  $SETUP_COMMAND --step deploy"
  exit 0
fi

if [[ $REDEPLOY_ONLY -eq 0 ]]; then
  # 鍵を書き換える前に、保管ファイルの控えを残します。
  BACKUP="$SECRETS_FILE.before-$PHASE-$(date -u +%Y%m%dT%H%M%SZ)"
  cp -p "$SECRETS_FILE" "$BACKUP"
  chmod 600 "$BACKUP"

  declare -a ROTATION_ARGS=("$PHASE")
  if [[ $FORCE -eq 1 ]]; then ROTATION_ARGS+=(--force); fi
  if ! RESULT_JSON="$(rotation "${ROTATION_ARGS[@]}")"; then
    rm -f "$BACKUP"
    exit 1
  fi
  say "鍵を書き換えました（$PHASE）。書き換える前の保管ファイルの控え: $BACKUP"
  show_keys "$RESULT_JSON"
fi

# デプロイに失敗したときに、やり直し方を表示して止まります。
deploy_failed() {
  {
    printf '\nデプロイが済んでいません。上のエラーの原因を直してから、次のコマンドでやり直してください。鍵は作り直されません。\n'
    if [[ "$PHASE" == retire ]]; then
      printf '  %s --step secrets\n' "$SETUP_COMMAND"
      printf '  %s --step deploy\n' "$SETUP_COMMAND"
    else
      printf '  bash %s %s\n' "$(quote_args "$SCRIPT_DIR/rotate-signing-key.sh")" "$PHASE"
    fi
  } >&2
  exit 1
}

say '公開鍵を production.env に書き、Auth Worker と API Worker をデプロイし直します。'
bash "$SCRIPT_DIR/setup.sh" --step secrets || deploy_failed
bash "$SCRIPT_DIR/setup.sh" --step deploy || deploy_failed
rotation deployed >/dev/null

say ''
case "$PHASE" in
  add)
    say 'add が済みました。API Worker と JWKS に、新しい公開鍵が配られました。署名は、前の鍵のままです。'
    note "次は、署名に使う鍵を替えます: bash $(quote_args "$SCRIPT_DIR/rotate-signing-key.sh") promote"
    ;;
  promote)
    say 'promote が済みました。新しいトークンは、新しい鍵で署名されます。'
    note '前の鍵で署名したトークンの期限が切れるまで、10 分以上待ちます。'
    note "そのあと、前の鍵を外します: bash $(quote_args "$SCRIPT_DIR/rotate-signing-key.sh") retire"
    ;;
  retire)
    say 'retire が済みました。前の鍵は、API Worker と JWKS から外れました。'
    note '書き換える前の保管ファイルの控え（secrets.json.before-…）には、前の秘密鍵が入っています。確かめが済んだら、消してください。'
    ;;
esac
