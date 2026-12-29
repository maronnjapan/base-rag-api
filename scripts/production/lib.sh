#!/usr/bin/env bash
# shellcheck shell=bash
#
# リポジトリの直下の setup.sh と、このフォルダーの control.sh、rotate-signing-key.sh が共用する部品です。
# このファイルは、単体では実行しません。
#
# 入っているもの:
#   - 画面への表示（見出し、結果、手作業の案内）
#   - 質問（端末で実行したときだけ質問します）
#   - 設定ファイル（production.env）と、作業の記録（.production/）の読み書き
#   - JSON の読み取り（jq を使わず、Node.js で読みます）
#   - cf コマンドの実行（--dry-run のときは、設定を変えるコマンドを表示するだけにします）
#
# 呼び出す側は、先に SCRIPT_DIR（このファイルがあるフォルダーの絶対パス）を決めてから lib_init を呼びます。

# bash 4.4 以上で実行されているかを、最初に確かめます。この確認だけは、古い bash でも読める書き方にしています。
# macOS に付属する bash は 3.2 で、このスクリプトが使う連想配列と inherit_errexit を扱えません。
# 古いときは、入っている新しい bash を探し、同じ引数で実行し直します。なければ、端末では入れるところまで進めます。
BASH_IS_NEW='[ "${BASH_VERSINFO[0]}" -gt 4 ] || { [ "${BASH_VERSINFO[0]}" -eq 4 ] && [ "${BASH_VERSINFO[1]}" -ge 4 ]; }'
if [ -z "${BASH_VERSINFO+set}" ] || ! eval "$BASH_IS_NEW"; then
  while :; do
    for new_bash in "$(command -v bash || :)" /opt/homebrew/bin/bash /usr/local/bin/bash /home/linuxbrew/.linuxbrew/bin/bash; do
      if [ -x "$new_bash" ] && "$new_bash" -c "$BASH_IS_NEW" 2>/dev/null; then exec "$new_bash" "$0" ${1+"$@"}; fi
    done
    printf 'このスクリプトは、bash 4.4 以上で動きます。今の bash は %s です。\n' "${BASH_VERSION:-不明}" >&2
    if [ ! -t 0 ]; then
      printf 'エラー: 新しい bash を入れてから、もう一度実行してください。Homebrew では、brew install bash で入れられます。\n' >&2
      exit 1
    fi
    if command -v brew >/dev/null 2>&1; then
      printf '新しい bash を入れるために、brew install bash を実行します。Enter キーを押してください（やめるときは Ctrl+C）: ' >&2
      read -r reply || exit 1
      brew install bash || printf 'brew install bash が失敗しました。上のエラーを確かめてください。\n' >&2
    else
      printf 'macOS では、https://brew.sh/ の手順で Homebrew を入れてから、別の端末で brew install bash を実行してください。\n' >&2
      printf '入れ終わったら Enter キーを押してください。続きから進みます（やめるときは Ctrl+C）: ' >&2
      read -r reply || exit 1
    fi
  done
fi
shopt -s inherit_errexit

# ------------------------------------------------------------
# 場所と、実行のしかた
# ------------------------------------------------------------

DRY_RUN=0        # 1 のときは、Cloudflare の設定もファイルも変えません
ASSUME_YES=0     # 1 のときは、スクリプトが行う操作の確認に「はい」と答えたものとして進みます
INTERACTIVE=0    # 1 のときは、端末から実行されています。足りない設定を質問します
CF_SIGNED_IN=0   # 1 のときは、Cloudflare にサインインできています。今の状態を問い合わせられます
CURRENT_STEP=''  # 実行中の手順の名前です。途中で止まったときの案内に使います
CF_OUT=''        # 直前に実行した cf コマンドの標準出力です
CF_ERR=''        # 直前に実行した cf コマンドのエラー出力（最後の 20 行）です
REPLY_TEXT=''    # 質問への答えです

lib_init() {
  REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
  HELPERS_DIR="$SCRIPT_DIR/helpers"
  # テストのために、設定ファイルと作業の記録の場所を環境変数で変えられます。
  ENV_FILE="${RAG_PRODUCTION_ENV_FILE:-$REPO_ROOT/production.env}"
  STATE_DIR="${RAG_PRODUCTION_STATE_DIR:-$REPO_ROOT/.production}"
  SECRETS_FILE="$STATE_DIR/secrets.json"
  STATE_FILE="$STATE_DIR/state.json"
  WORKERS_DIR="$REPO_ROOT/workers"
  # cf は、Worker のパッケージに入っているものを使います。CF_BIN を指定すると、そのコマンドを使います。
  CF_BIN="${CF_BIN:-$WORKERS_DIR/auth/node_modules/.bin/cf}"
  CURL_BIN="${CURL_BIN:-curl}"
  SETUP_COMMAND="$(quote_args "$REPO_ROOT/setup.sh")"

  # cf が利用状況を送らないようにします。
  export CF_SEND_TELEMETRY=false DO_NOT_TRACK=1

  if [[ -t 0 && -t 1 ]]; then INTERACTIVE=1; fi

  WORK_TMP="$(mktemp -d "${TMPDIR:-/tmp}/rag-production.XXXXXX")"
  trap on_exit EXIT
  trap 'exit 130' INT TERM
}

# 終了するときに、作業用のファイルを消します。途中で止まったときは、続きから実行する方法を表示します。
on_exit() {
  local status=$?
  rm -rf "${WORK_TMP:-}" 2>/dev/null || true
  # シークレットを書いた一時ファイルが残らないように、フォルダーごと消します。
  if [[ -n "${STATE_DIR:-}" && -d "$STATE_DIR/tmp" ]]; then rm -rf "$STATE_DIR/tmp" 2>/dev/null || true; fi
  if [[ $status -ne 0 && $status -ne 2 && $status -ne 3 && -n "$CURRENT_STEP" ]]; then
    {
      printf '\n「%s」の手順の途中で止まりました。\n' "$CURRENT_STEP"
      printf '上のエラーの原因を直してから、次のコマンドで続きから実行してください。済んでいる手順は、もう一度実行しても変更されません。\n'
      printf '  %s --from %s\n' "$SETUP_COMMAND" "$CURRENT_STEP"
    } >&2
  fi
}

# ------------------------------------------------------------
# 表示
# ------------------------------------------------------------

say() { printf '%s\n' "$*"; }
note() { printf '  %s\n' "$*"; }
problem() { printf 'エラー: %s\n' "$*" >&2; }
die() {
  problem "$1"
  shift
  local line
  for line in "$@"; do printf '  %s\n' "$line" >&2; done
  exit 1
}

# 複数行の文章を、行の先頭を下げて表示します。
indent_text() {
  local line
  while IFS= read -r line; do printf '  %s\n' "$line"; done <<<"$1"
}

# コマンドの引数を、そのまま貼り付けて実行できる形にします。
quote_args() {
  local out='' arg
  for arg in "$@"; do
    if [[ "$arg" =~ ^[A-Za-z0-9_./:=@%+,-]+$ ]]; then
      out+=" $arg"
    else
      out+=" '${arg//\'/\'\\\'\'}'"
    fi
  done
  printf '%s' "${out# }"
}

# 最後のまとめに出す記録です。
declare -a CHANGED_ITEMS=() KEPT_ITEMS=() SKIPPED_ITEMS=() MANUAL_ITEMS=() ATTENTION_ITEMS=()

# 作ったもの、変えたものを記録します。--dry-run のときは、予定として記録します。
changed() {
  CHANGED_ITEMS+=("$1")
  if [[ $DRY_RUN -eq 1 ]]; then note "予定: $1"; else note "完了: $1"; fi
}
# すでにあって、変えなかったものを記録します。
kept() {
  KEPT_ITEMS+=("$1")
  note "変更なし: $1"
}
# 行わなかったことと、その理由を記録します。
skipped() {
  SKIPPED_ITEMS+=("$1")
  note "行いませんでした: $1"
}
# 運用の前に見てほしいことを記録します。
attention() {
  ATTENTION_ITEMS+=("$1")
  note "注意: $1"
}

# ------------------------------------------------------------
# 質問（端末で実行したときだけ使います）
# ------------------------------------------------------------

trim() {
  local text="$1"
  text="${text#"${text%%[![:space:]]*}"}"
  text="${text%"${text##*[![:space:]]}"}"
  printf '%s' "$text"
}

# 入力が閉じられたとき（Ctrl+D）に止まります。同じ質問を繰り返し続けないようにするためです。
input_closed() {
  printf '\n' >&2
  die '入力が閉じられたので、ここで止まります。'
}

# ask <質問> [既定値]: 答えを REPLY_TEXT に入れます。何も入力しなければ、既定値になります。
ask() {
  local question="$1" default="${2:-}" answer=''
  if [[ -n "$default" ]]; then printf '%s [%s]: ' "$question" "$default"; else printf '%s: ' "$question"; fi
  IFS= read -r answer || [[ -n "$answer" ]] || input_closed
  answer="$(trim "$answer")"
  REPLY_TEXT="${answer:-$default}"
}

# ask_hidden <質問>: 入力した文字を画面に出さずに読みます。パスワードとシークレットに使います。
ask_hidden() {
  local answer=''
  printf '%s: ' "$1"
  IFS= read -r -s answer || [[ -n "$answer" ]] || input_closed
  printf '\n'
  REPLY_TEXT="$answer"
}

# confirm <質問> [y|n]: スクリプトが行う操作を、実行してよいか確かめます。2 番目の引数は、Enter だけを押したときの答えです。
#   --yes を指定したときは「はい」として進みます。端末でないときは「いいえ」として進みます。
confirm() {
  if [[ $ASSUME_YES -eq 1 ]]; then return 0; fi
  if [[ $INTERACTIVE -ne 1 ]]; then return 1; fi
  ask_yes_no "$@"
}

# ask_yes_no <質問> [y|n]: 利用者にしか答えられないことを尋ねます。--yes を指定していても尋ねます。
ask_yes_no() {
  ask "$1 (y/n)" "${2:-n}"
  [[ "$REPLY_TEXT" == y || "$REPLY_TEXT" == Y || "$REPLY_TEXT" == yes ]]
}

# ask_retry: 失敗した操作を、利用者が原因を直してからもう一度試すかどうかを尋ねます。端末でなければ 0 以外を返します。
#   $(...) の中からも呼ばれるので、質問はエラー出力に表示します。
ask_retry() {
  [[ $INTERACTIVE -eq 1 ]] || return 1
  local answer=''
  printf '原因を直したら、Enter キーを押してください。もう一度試します（ここで止めるときは s と入力して Enter）: ' >&2
  IFS= read -r answer || return 1
  [[ "$answer" != s && "$answer" != S ]]
}

# wait_for_enter <質問>: Enter キーが押されるのを、POLL_SECONDS 秒だけ待ちます。
#   結果を WAIT_RESULT に入れます。entered は Enter、later は s、timeout は時間切れです。
#   時間切れのたびに呼び出す側が今の状態を確かめるので、反映を待つあいだ、利用者は何度も Enter キーを押さずに済みます。
POLL_SECONDS="${RAG_POLL_SECONDS:-30}"
WAIT_RESULT=''
wait_for_enter() {
  local answer='' status=0
  IFS= read -r -t "$POLL_SECONDS" answer || status=$?
  if [[ $status -gt 128 ]]; then
    WAIT_RESULT=timeout
  elif [[ $status -ne 0 && -z "$answer" ]]; then
    input_closed
  elif [[ "$answer" == s || "$answer" == S ]]; then
    WAIT_RESULT=later
  else
    WAIT_RESULT=entered
  fi
}

# ------------------------------------------------------------
# 必要なコマンド
# ------------------------------------------------------------

# ensure_tool <表示名> <確かめる関数> <Homebrew での名前> <入手先> <使いみち>
#   コマンドがなければ、入れ方を表示します。端末では、入れ終わるのを待って先へ進みます。端末でなければ止まります。
ensure_tool() {
  local label="$1" check="$2" package="$3" page="$4" purpose="$5"
  while ! "$check"; do
    if [[ $INTERACTIVE -ne 1 ]]; then
      die "$label が見つからないか、バージョンが古いです。" "$purpose" "入れてから、もう一度実行してください。入手先: $page"
    fi
    say ''
    say "$label が必要です。見つからないか、バージョンが古いです。"
    note "$purpose"
    if command -v brew >/dev/null 2>&1 && confirm "Homebrew で入れますか（brew install $package）" y; then
      brew install "$package" || note 'brew install が失敗しました。上のエラーを確かめてください。'
      hash -r
      if "$check"; then break; fi
    fi
    note "次のページの手順で入れてください: $page"
    ask '入れ終わったら Enter キーを押してください。続きから進みます（やめるときは Ctrl+C）'
    hash -r
  done
}

node_is_ready() {
  command -v node >/dev/null 2>&1 &&
    node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 18) ? 0 : 1)' 2>/dev/null
}
openssl_is_ready() { command -v openssl >/dev/null 2>&1; }
curl_is_ready() { command -v "$CURL_BIN" >/dev/null 2>&1; }

ensure_tools() {
  ensure_tool 'Node.js 22.18 以上' node_is_ready node https://nodejs.org/ 'このスクリプトは、TypeScript のファイルを Node.js でそのまま読み込みます。'
  ensure_tool openssl openssl_is_ready openssl https://openssl-library.org/source/ 'クライアント証明書の鍵と、証明書の署名要求を作るために使います。'
  ensure_tool curl curl_is_ready curl https://curl.se/download.html 'デプロイしたあとに、認可サーバーと API の応答を確かめるために使います。'
}

# ------------------------------------------------------------
# JSON の読み取り
# ------------------------------------------------------------

# json_query <JSON> <式>: JSON を d、JSON の中の一覧を rows として式を計算し、結果を出力します。
#   文字列はそのまま、ほかの値は JSON で出力します。null と undefined は何も出力しません。
#   JSON は標準入力で渡します。シークレットを含む JSON が、コマンドの引数に出ないようにするためです。
json_query() {
  printf '%s' "$1" | node -e '
const expression = process.argv[1]
let text = ""
process.stdin.setEncoding("utf8").on("data", chunk => { text += chunk }).on("end", () => {
  const d = text.trim() === "" ? null : JSON.parse(text)
  // 一覧を返す API は、配列をそのまま返すものと、result などの項目に入れて返すものがあります。
  const rows = Array.isArray(d) ? d : [d?.result, d?.items, d?.buckets, d?.rules].find(Array.isArray) ?? []
  const value = new Function("d", "rows", `return (${expression})`)(d, rows)
  if (value === undefined || value === null) return
  process.stdout.write(typeof value === "string" ? value : JSON.stringify(value))
})' "$2"
}

# json_true <JSON> <式>: 式が成り立つときに、終了コード 0 を返します。
json_true() {
  [[ "$(json_query "$1" "Boolean($2)")" == true ]]
}

# json_valid <文字列>: JSON として読めるときに、終了コード 0 を返します。
json_valid() {
  printf '%s' "$1" | node -e '
let text = ""
process.stdin.setEncoding("utf8").on("data", chunk => { text += chunk }).on("end", () => {
  try { JSON.parse(text) } catch { process.exit(1) }
})' 2>/dev/null
}

# ------------------------------------------------------------
# 設定ファイル（production.env）
# ------------------------------------------------------------

# production.env を読み、設定をシェルの変数にします。
#   同じ名前の環境変数に値があるときは、環境変数の値を使います。
load_settings() {
  [[ -f "$ENV_FILE" ]] || return 0
  local loaded="$WORK_TMP/settings.bin" name value
  if ! node "$HELPERS_DIR/settings.mjs" load "$ENV_FILE" >"$loaded"; then
    die "設定ファイルを読めませんでした: $ENV_FILE"
  fi
  while IFS= read -r -d '' name && IFS= read -r -d '' value; do
    if [[ -z "${!name:-}" ]]; then printf -v "$name" '%s' "$value"; fi
    export "${name?}"
  done <"$loaded"
  rm -f "$loaded"
}

# setting <名前>: 設定の値を出力します。設定がなければ、何も出力しません。
setting() {
  printf '%s' "${!1:-}"
}

# save_setting <名前> <値>: 設定を変数に入れ、production.env に書きます。
save_setting() {
  local name="$1" value="$2"
  printf -v "$name" '%s' "$value"
  export "${name?}"
  if [[ $DRY_RUN -eq 1 ]]; then
    note "--dry-run なので、$name を $ENV_FILE に書き込みません。"
    return 0
  fi
  node "$HELPERS_DIR/settings.mjs" set "$ENV_FILE" "$name" "$value" || die "設定ファイルに書けませんでした: $ENV_FILE"
}

# 必要な設定がないときに、設定のしかたを表示して、終了コード 2 で止まります。
stop_for_setting() {
  local name="$1" meaning="$2" example="$3"
  {
    printf 'エラー: 必要な設定がありません: %s（%s）\n' "$name" "$meaning"
    printf '  設定ファイル %s に次の形で書くか、同じ名前の環境変数で指定してください。\n' "$ENV_FILE"
    printf "    %s='%s'\n" "$name" "$example"
    printf '  書いたら、次のコマンドで続きから実行してください。\n'
    printf '    %s --from %s\n' "$SETUP_COMMAND" "${CURRENT_STEP:-settings}"
  } >&2
  exit 2
}

# ------------------------------------------------------------
# 作業の記録（.production/state.json）と、シークレットの保管ファイル（.production/secrets.json）
# ------------------------------------------------------------

state_get() {
  [[ -f "$STATE_FILE" ]] || return 0
  node "$HELPERS_DIR/store.mjs" state-get "$STATE_FILE" "$1"
}

# state_set <キー> <値>: --dry-run のときは書き込みません。
state_set() {
  [[ $DRY_RUN -eq 1 ]] && return 0
  node "$HELPERS_DIR/store.mjs" state-set "$STATE_FILE" "$1" "$2" || die "作業の記録に書けませんでした: $STATE_FILE"
}

secret_has() {
  [[ -f "$SECRETS_FILE" ]] || return 1
  node "$HELPERS_DIR/store.mjs" secret-has "$SECRETS_FILE" "$1"
}

# シークレットを書く一時ファイルのパスを出力します。フォルダーは、所有者だけが読めるようにします。
secret_temp_file() {
  mkdir -p "$STATE_DIR/tmp"
  chmod 700 "$STATE_DIR" "$STATE_DIR/tmp"
  printf '%s' "$STATE_DIR/tmp/$1.$$.json"
}

# ------------------------------------------------------------
# cf コマンド
# ------------------------------------------------------------

cf_available() {
  [[ -x "$CF_BIN" ]]
}

# cf_exec <実行するフォルダー> <引数>...: cf を実行します。標準出力は CF_OUT、エラー出力の最後の 20 行は CF_ERR に入ります。
#   標準入力を閉じて実行します。cf が質問を出して止まらないようにするためです。
cf_exec() {
  local dir="$1" status=0 error_file
  shift
  error_file="$(mktemp "$WORK_TMP/cf-error.XXXXXX")"
  CF_OUT="$(cd "$dir" && "$CF_BIN" "$@" </dev/null 2>"$error_file")" || status=$?
  CF_ERR="$(tail -n 20 "$error_file")"
  rm -f "$error_file"
  return "$status"
}

# 失敗した cf コマンドと、cf が出したエラーを表示します。
show_cf_failure() {
  {
    printf 'エラー: 次のコマンドが失敗しました。\n'
    printf '  cf %s\n' "$(quote_args "$@")"
    if [[ -n "$CF_ERR" ]]; then indent_text "$CF_ERR"; fi
  } >&2
}

# cf_read <引数>...: 今の状態を問い合わせます。設定を変えないので、--dry-run のときも実行します。
#   失敗したときは、エラーを表示せずに 0 以外を返します。呼び出す側が、失敗の扱いを決めます。
cf_read() {
  cf_exec "$REPO_ROOT" "$@" || return 1
  if [[ -n "$CF_OUT" ]] && ! json_valid "$CF_OUT"; then
    CF_ERR='cf の出力を JSON として読めませんでした。'
    return 1
  fi
}

# cf_must_read <引数>...: 今の状態を問い合わせます。失敗したら、端末ではもう一度試すかを尋ね、端末でなければ止まります。
cf_must_read() {
  until cf_read "$@"; do
    show_cf_failure "$@"
    ask_retry || exit 1
  done
}

# cf_change <引数>...: Cloudflare の設定を変えるコマンドを実行します。
#   --dry-run のときは、コマンドを表示するだけで実行しません。
#   失敗したら、端末ではもう一度試すかを尋ね、端末でなければ止まります。
cf_change() {
  if [[ $DRY_RUN -eq 1 ]]; then
    note "--dry-run なので実行しません: cf $(quote_args "$@")"
    CF_OUT=''
    return 0
  fi
  until cf_exec "$REPO_ROOT" "$@"; do
    show_cf_failure "$@"
    ask_retry || exit 1
  done
}

# cf_try_change <引数>...: cf_change と同じですが、失敗しても止まらずに 0 以外を返します。
cf_try_change() {
  if [[ $DRY_RUN -eq 1 ]]; then
    note "--dry-run なので実行しません: cf $(quote_args "$@")"
    CF_OUT=''
    return 0
  fi
  cf_exec "$REPO_ROOT" "$@"
}

# 今の状態を Cloudflare に問い合わせられるかどうかを返します。
#   サインインしていない --dry-run では問い合わせられないので、「まだない」ものとして予定を表示します。
can_lookup() {
  [[ $CF_SIGNED_IN -eq 1 ]]
}

# サインインしているかどうかを確かめます。結果は WHOAMI_JSON に入ります。
#   cf auth whoami の終了コードではなく、出力の内容で判断します。
WHOAMI_JSON=''
cf_signed_in() {
  WHOAMI_JSON=''
  cf_available || return 1
  cf_exec "$REPO_ROOT" auth whoami --json || true
  json_valid "$CF_OUT" || return 1
  [[ -n "$CF_OUT" ]] || return 1
  WHOAMI_JSON="$CF_OUT"
  json_true "$WHOAMI_JSON" 'd && d.authenticated === true && d.tokenValid !== false'
}

# ------------------------------------------------------------
# 構成の名前（workers/shared/stack.ts と同じ決め方で求めます）
# ------------------------------------------------------------

STACK_JSON=''

# json_assign <JSON> <変数名=式>...: JSON から複数の値を読み、シェルの変数に入れます。
json_assign() {
  local json="$1" pair value index=0
  shift
  local -a names=() expressions=()
  for pair in "$@"; do
    names+=("${pair%%=*}")
    expressions+=("${pair#*=}")
  done
  while IFS= read -r -d '' value; do
    printf -v "${names[index]}" '%s' "$value"
    index=$((index + 1))
  done < <(printf '%s' "$json" | node -e '
let text = ""
process.stdin.setEncoding("utf8").on("data", chunk => { text += chunk }).on("end", () => {
  const d = JSON.parse(text)
  for (const expression of process.argv.slice(1)) {
    const value = new Function("d", `return (${expression})`)(d)
    process.stdout.write((value === undefined || value === null ? "" : typeof value === "string" ? value : JSON.stringify(value)) + "\0")
  }
})' "${expressions[@]}")
  [[ $index -eq ${#names[@]} ]] || die 'JSON から値を読めませんでした。'
}

# run_ts <TypeScript のファイル> [引数]...: Node.js で、TypeScript のファイルをそのまま実行します。
#   Node.js 22 は、この使い方を試験的な機能として警告します。画面の案内が読みにくくなるので、その警告だけを止めます。
run_ts() {
  node --disable-warning=ExperimentalWarning "$@"
}

# 設定から、Worker、ホスト、リソースの名前を求めます。
load_stack() {
  STACK_JSON="$(run_ts "$HELPERS_DIR/stack-info.mjs")" || die '設定から、構成の名前を求められませんでした。' '上に表示された原因を直してから、もう一度実行してください。'
  json_assign "$STACK_JSON" \
    PREFIX=d.prefix ZONE=d.zone MTLS='d.mtls ? "on" : "off"' \
    AUTH_HOST=d.authHost AUTH_MTLS_HOST=d.authMtlsHost API_HOST=d.apiHost API_MTLS_HOST=d.apiMtlsHost \
    ISSUER=d.issuer API_AUDIENCE=d.apiAudience \
    AUTH_WORKER=d.names.auth API_WORKER=d.names.api STATE_WORKER=d.names.state AUDIT_WORKER=d.names.audit MONITOR_WORKER=d.names.monitor \
    AUTH_DB=d.names.authDb AUDIT_DB=d.names.auditDb \
    AUDIT_QUEUE=d.names.auditQueue AUDIT_DLQ=d.names.auditDeadLetterQueue CONTROL_QUEUE=d.names.controlQueue \
    AUDIT_BUCKET=d.names.auditBucket AI_GATEWAY=d.names.aiGateway \
    MONITOR_CLIENT_ID=d.monitorClientId ALERT_EMAIL_TO=d.alertEmailTo ALERT_EMAIL_FROM=d.alertEmailFrom \
    VECTOR_DIMENSIONS=d.dimensions CLAUDE_MODEL=d.claudeModel QUERY_SCOPE=d.queryScope
  # アプリのトークンを結び付ける相手です。dpop はアプリが持つ鍵、mtls はアプリのサーバーが持つクライアント証明書です。
  APP_SENDER="$(setting RAG_APP_SENDER)"
  APP_SENDER="${APP_SENDER:-dpop}"
}

# ゾーンを指定する引数です。ID が分かっていれば ID を、分からなければドメイン名を使います。
ZONE_ID=''
zone_ref() {
  printf '%s' "${ZONE_ID:-$ZONE}"
}

# ------------------------------------------------------------
# あとの手順と運用で使う ID（D1 と Queue）
# ------------------------------------------------------------

# lookup_d1_id <データベースの名前>: ID を出力します。なければ何も出力しません。
lookup_d1_id() {
  cf_must_read d1 list --name "$1"
  json_query "$CF_OUT" "rows.find(row => row.name === $(js_string "$1"))?.uuid"
}

# lookup_queue_id <Queue の名前>: ID を出力します。なければ何も出力しません。
lookup_queue_id() {
  cf_must_read queues list --name "$1"
  json_query "$CF_OUT" "rows.find(row => row.queue_name === $(js_string "$1"))?.queue_id"
}

# 文字列を、JavaScript の式に書ける形（JSON の文字列）にします。
js_string() {
  node -e 'process.stdout.write(JSON.stringify(process.argv[1]))' "$1"
}

# known_id <記録のキー> <調べる関数> <名前>: 記録にあればその ID を、なければ Cloudflare に問い合わせた ID を出力します。
known_id() {
  local key="$1" lookup="$2" name="$3" id
  id="$(state_get "$key")"
  if [[ -z "$id" ]] && can_lookup; then
    id="$("$lookup" "$name")"
    if [[ -n "$id" ]]; then state_set "$key" "$id"; fi
  fi
  printf '%s' "$id"
}

# ------------------------------------------------------------
# 手作業の案内
# ------------------------------------------------------------

# manual_guide <見出し> <何のための設定か> <設定できない理由> <開くページ> <操作> <終わったあとの確認>
#   手作業の案内を、いつも同じ並びで表示します。
manual_guide() {
  say ''
  say '------------------------------------------------------------'
  say "手作業が必要です: $1"
  say '------------------------------------------------------------'
  say '何のための設定か'
  indent_text "$2"
  say 'このスクリプトで設定できない理由'
  indent_text "$3"
  say '開くページ'
  indent_text "$4"
  say '操作'
  indent_text "$5"
  say '終わったあとの確認'
  indent_text "$6"
  say '------------------------------------------------------------'
}

# 手作業が済んだという記録を読み書きします。スクリプトから確かめられない手作業に使います。
manual_is_done() {
  [[ "$(state_get "manual.$1")" == done ]]
}
manual_mark_done() {
  state_set "manual.$1" done
}

# manual_step <ID> <blocking|later> <確かめる関数> <見出し> <目的> <理由> <ページ> <操作> <確認>
#
#   確かめる関数を渡したときは、その関数が 0 を返すまで「済んでいない」と扱います。
#   関数の名前の前に ? を付けると、済んでいても確かめられないことがある手作業として扱います。
#   確かめる関数が空のときは、スクリプトから確かめられない手作業です。
#   あとの 2 つでは、端末では「済みました」という答えを、端末でなければ --done <ID> の指定を、済んだ記録にします。
#
#   端末では、済むまで待ってから先へ進みます。待つあいだも、確かめる関数を一定の間隔で呼び、済んだら自動で進みます。
#   blocking は、済むまで先へ進めない手作業です。端末でなければ、その場で終了コード 3 で止まります。
#     もう一度実行したときに済んだことが分かるように、スクリプトから確かめられる手作業だけに使います。
#   later は、あとで行ってもよい手作業です。残っていることを記録して先へ進み、最後に終了コード 3 で終わります。
#   結果は MANUAL_RESULT（done か pending）に入ります。
MANUAL_RESULT=''
MANUAL_ENTERED=0   # 利用者が Enter キーを押したあとの確認では 1 になります
manual_step() {
  local id="$1" kind="$2" check="$3" title="$4" uncertain=0
  shift 3
  if [[ "$check" == '?'* ]]; then
    uncertain=1
    check="${check#'?'}"
  fi
  MANUAL_RESULT=done
  MANUAL_ENTERED=0
  if [[ -z "$check" || $uncertain -eq 1 ]] && manual_is_done "$id"; then
    kept "$title（済んだと記録されています）"
    return 0
  fi
  if [[ -n "$check" ]] && can_lookup && "$check"; then return 0; fi

  manual_guide "$@"

  if [[ $DRY_RUN -eq 1 ]]; then
    MANUAL_RESULT=pending
    MANUAL_ITEMS+=("$id|$title")
    return 0
  fi

  if [[ $INTERACTIVE -eq 1 ]] && wait_for_manual "$id" "$check" "$uncertain" "$title"; then return 0; fi

  MANUAL_RESULT=pending
  MANUAL_ITEMS+=("$id|$title")
  if [[ "$kind" == blocking ]]; then stop_for_manual "$title"; fi
  return 0
}

# 端末で、手作業が済むまで待ちます。利用者があとで行うと答えたときは、0 以外を返します。
wait_for_manual() {
  local id="$1" check="$2" uncertain="$3" title="$4" prompt='操作が済んだら Enter キーを押してください（あとで行うときは s と入力して Enter）: '
  if [[ -n "$check" ]]; then note "Enter キーを押さなくても、${POLL_SECONDS} 秒ごとに確かめます。済んだことを確かめられると、自動で先へ進みます。"; fi
  printf '%s' "$prompt"
  while true; do
    if [[ -z "$check" ]]; then
      IFS= read -r REPLY_TEXT || [[ -n "$REPLY_TEXT" ]] || input_closed
      if [[ "$REPLY_TEXT" == s || "$REPLY_TEXT" == S ]]; then return 1; fi
      manual_mark_done "$id"
      changed "$title（済んだと記録しました）"
      return 0
    fi
    wait_for_enter
    case "$WAIT_RESULT" in
      later) return 1 ;;
      timeout)
        MANUAL_ENTERED=0
        if "$check"; then
          printf '\n'
          changed "$title（確かめました）"
          return 0
        fi
        continue
        ;;
    esac
    MANUAL_ENTERED=1
    if "$check"; then
      changed "$title（確かめました）"
      return 0
    fi
    if [[ $uncertain -eq 1 ]]; then
      note 'Cloudflare に問い合わせましたが、済んだことを確かめられませんでした。'
      if ask_yes_no '操作が済んでいるなら y と入力してください。このまま先へ進みます'; then
        manual_mark_done "$id"
        changed "$title（済んだと記録しました）"
        return 0
      fi
    else
      note 'まだ確かめられません。反映に時間がかかる設定もあります。このまま待つか、操作を見直してから Enter キーを押してください。'
    fi
    printf '%s' "$prompt"
  done
}

# 済むまで先へ進めない手作業が残っているときに、続きから実行する方法を表示して、終了コード 3 で止まります。
stop_for_manual() {
  {
    printf '\n手作業が残っているので、ここで止まります: %s\n' "$1"
    printf '上の案内の操作を済ませてから、次のコマンドで続きから実行してください。\n'
    printf '  %s --from %s\n' "$SETUP_COMMAND" "$CURRENT_STEP"
  } >&2
  exit 3
}
