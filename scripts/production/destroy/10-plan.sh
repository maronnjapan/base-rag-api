# shellcheck shell=bash
#
# 消す前の手順です。設定と作業の記録を読み、消すものを Cloudflare の今の状態と比べて決め、利用者に確かめます。
# destroy.sh が読み込みます。単体では実行しません。

# 設定ファイルには書きません。質問の答えは、今回の実行だけで使います。
SAVE_SETTINGS=0
# 済んだ手作業の記録を、setup.sh の手作業と分けます。
MANUAL_KEY=destroyed
GUIDE_PURPOSE='何のための操作か'
GUIDE_REASON='このスクリプトで行えない理由'
SIGNIN_PURPOSE='このスクリプトは、cf コマンドで Cloudflare のリソースを消します。'
SIGNIN_DRY_RUN='--dry-run なので、Cloudflare には問い合わせずに、作業の記録にあるものを表示します。'

# 最後のまとめに出す記録です。
declare -a REMOVED_ITEMS=() RESTORED_ITEMS=() FAILED_ITEMS=() UNDECIDED_ITEMS=()

removed() {
  REMOVED_ITEMS+=("$1")
  if [[ $DRY_RUN -eq 1 ]]; then note "予定: $1 を消す"; else note "消しました: $1"; fi
}
restored() {
  RESTORED_ITEMS+=("$1")
  if [[ $DRY_RUN -eq 1 ]]; then note "予定: $1 を元に戻す"; else note "元に戻しました: $1"; fi
}
# 消せなかったものを記録します。ほかのものは続けて消し、最後にまとめて表示します。
failed() {
  FAILED_ITEMS+=("$1")
  problem "$1"
}

# ------------------------------------------------------------
# prereq、settings、signin
# ------------------------------------------------------------

destroy_prereq() {
  note "bash ${BASH_VERSION}"
  note "Node.js $(node -p process.versions.node)"
  # cf が入っていれば、依存パッケージが古くても入れ直しません。
  if ! cf_available; then install_dependencies; fi
  show_cf_version
}

destroy_settings() {
  local recorded=''
  if [[ -f "$ENV_FILE" ]]; then note "設定ファイル: $ENV_FILE"; else note "設定ファイルはありません: $ENV_FILE"; fi
  if [[ -f "$STATE_FILE" ]]; then
    note "作業の記録: $STATE_FILE"
    recorded="$(state_get zone.name)"
  else
    note "作業の記録はありません: $STATE_FILE"
  fi

  # production.env をなくしていても、作業の記録からゾーンが分かります。
  if [[ -z "$(setting RAG_ZONE)" && -n "$recorded" ]]; then
    export RAG_ZONE="$recorded"
    note "ゾーンは、作業の記録にある $recorded を使います。"
  fi
  if [[ -z "$(setting RAG_ZONE)" && ! -f "$STATE_FILE" ]]; then ask_zone; fi
  # RAG_MTLS を書いていないときは、クライアント証明書を使う接続の設定も調べます。
  export RAG_MTLS="${RAG_MTLS:-on}"

  check_prefix
  load_stack --names
  # 確かめるときに入力してもらう名前です。ゾーンが決まる前に setup.sh をやめていたときは、名前の先頭に付ける文字を使います。
  CONFIRM_NAME="${ZONE:-$PREFIX}"
}

# 設定ファイルも作業の記録もないときに、どのゾーンの構成を消すのかを聞きます。
ask_zone() {
  note '設定ファイルも作業の記録もないので、消すものを決められません。すでに消し終えているなら、することはありません。'
  if [[ $INTERACTIVE -ne 1 || $DRY_RUN -eq 1 ]]; then
    stop_for_setting RAG_ZONE '消す構成のゾーンの名前。setup.sh を実行したときと同じ値' 'example.com'
  fi
  note '別のフォルダーや別のコンピューターから構築した構成を消すときは、そのゾーンの名前を入力してください。'
  while true; do
    ask 'ゾーンの名前（消すものがなければ、何も入力せずに Enter キーを押してください）'
    if [[ -z "$REPLY_TEXT" ]]; then
      note '何も消さずに終わります。'
      CURRENT_STEP=''
      exit 0
    fi
    if valid_zone "$REPLY_TEXT"; then break; fi
    problem 'ゾーンの名前は、example.com のような形で入力してください。'
  done
  export RAG_ZONE="$REPLY_TEXT"
}

destroy_signin() {
  local -a accounts=()
  # 作業の記録にあるアカウントが 1 つなら、そのアカウントを使います。
  if [[ -z "$(setting CLOUDFLARE_ACCOUNT_ID)" && -f "$STATE_FILE" ]]; then
    mapfile -t accounts < <(node "$HELPERS_DIR/store.mjs" made-accounts "$STATE_FILE")
    if [[ ${#accounts[@]} -eq 1 ]]; then export CLOUDFLARE_ACCOUNT_ID="${accounts[0]}"; fi
  fi
  sign_in
}

# ------------------------------------------------------------
# plan: 消すものを決めて、確かめる
# ------------------------------------------------------------

PLAN_FILE=''

# plan_request [手順]...: inventory.mjs と local-files.mjs に渡す、調べる内容の JSON を出力します。
plan_request() {
  local cf=''
  if can_lookup; then cf="$CF_BIN"; fi
  printf '%s' "$STACK_JSON" | node -e '
const [bin, root, account, stateFile, stateDir, envFile, include, unrecorded, dependencies, ...steps] = process.argv.slice(1)
let text = ""
process.stdin.setEncoding("utf8").on("data", chunk => { text += chunk }).on("end", () => {
  process.stdout.write(JSON.stringify({
    cf: bin ? { bin, cwd: root } : undefined,
    root, account, stateFile, stateDir, envFile, unrecorded,
    stack: JSON.parse(text),
    include: include === "1",
    installedDependencies: dependencies === "1",
    steps: steps.length > 0 ? steps : undefined,
  }))
})' "$cf" "$REPO_ROOT" "${CLOUDFLARE_ACCOUNT_ID:-}" "$STATE_FILE" "$STATE_DIR" "$ENV_FILE" "$INCLUDE_UNRECORDED" "$LOCAL_UNRECORDED" "$INSTALLED_DEPENDENCIES" "$@"
}

# make_plan [手順]...: 指定した手順で消すものを調べます。何も指定しないと、すべての手順を調べます。
#   Cloudflare の一部を調べられなくても、ほかの分の結果を PLAN_FILE に入れます。調べられなかったものは show_problems で表示します。
make_plan() {
  PLAN_FILE="$WORK_TMP/plan.json"
  plan_request "$@" | node "$HELPERS_DIR/inventory.mjs" plan "$PLAN_FILE" || die '消すものを調べられませんでした。'
}

# plan_lines <コマンド> [引数]...: 調べた結果を、表示する行にして出力します。
plan_lines() { node "$HELPERS_DIR/inventory.mjs" "$1" "$PLAN_FILE" "${@:2}"; }

# read_fields <コマンド> [引数]...: 調べた結果を、FIELDS に入れます。値の中の改行や空白は、そのまま残ります。
declare -a FIELDS=()
read_fields() {
  node "$HELPERS_DIR/inventory.mjs" "$1" "$PLAN_FILE" "${@:2}" >"$WORK_TMP/fields.bin" || die '調べた結果を読めませんでした。'
  mapfile -d '' -t FIELDS <"$WORK_TMP/fields.bin"
  FIELD_INDEX=0
}

# next_record: FIELDS から、項目の数が先頭に付いた 1 件を取り出して RECORD に入れます。残っていなければ 0 以外を返します。
FIELD_INDEX=0
declare -a RECORD=()
next_record() {
  local count
  [[ $FIELD_INDEX -lt ${#FIELDS[@]} ]] || return 1
  count="${FIELDS[FIELD_INDEX]}"
  RECORD=("${FIELDS[@]:FIELD_INDEX+1:count}")
  FIELD_INDEX=$((FIELD_INDEX + 1 + count))
}

# plan_keys <手順か all> <動作>...: 対象のキーを PLAN_KEYS に入れます。
declare -a PLAN_KEYS=()
plan_keys() {
  read_fields keys "$@"
  PLAN_KEYS=("${FIELDS[@]}")
}

# show_problems <手順か all>: 調べられなかったものを表示します。1 件もなければ 0 以外を返します。
declare -a PROBLEM_COMMANDS=()
show_problems() {
  PROBLEM_COMMANDS=()
  read_fields problems "$1"
  while next_record; do
    PROBLEM_COMMANDS+=("${RECORD[0]}")
    {
      printf 'エラー: 次のコマンドで、今の状態を調べられませんでした。\n'
      printf '  %s\n' "${RECORD[0]}"
      if [[ -n "${RECORD[1]}" ]]; then indent_text "${RECORD[1]}"; fi
    } >&2
  done
  [[ ${#PROBLEM_COMMANDS[@]} -gt 0 ]]
}

# 今回の実行で行う手順だけを調べます。
declare -a WANTED_STEPS=()
CLOUD_STEPS=(workers hostnames mtls waf queues r2 d1 vectorize ai-gateway turnstile email spend zone)
wanted_steps() {
  local id reached=0
  WANTED_STEPS=()
  for id in "${CLOUD_STEPS[@]}"; do
    if [[ -n "$ONLY_STEP" && "$id" != "$ONLY_STEP" ]]; then continue; fi
    if [[ -n "$FROM_STEP" ]]; then
      if [[ "$id" == "$FROM_STEP" ]]; then reached=1; fi
      if [[ $reached -eq 0 ]]; then continue; fi
    fi
    WANTED_STEPS+=("$id")
  done
}

destroy_plan() {
  wanted_steps
  if [[ ${#WANTED_STEPS[@]} -gt 0 ]]; then
    if can_lookup; then note 'Cloudflare の今の状態を調べています（1 分ほどかかることがあります）。'; fi
    make_plan "${WANTED_STEPS[@]}"
    while show_problems all; do
      if ! ask_again 'この分を調べずに先へ進むときは s'; then
        note '調べられなかった分は、消さずに残ります。ほかのものを消したあとに、もう一度試します。'
        break
      fi
      make_plan "${WANTED_STEPS[@]}"
    done
    decide_unrecorded
    # Worker を消すと決めると、そのホスト名の証明書も調べられるようになります。決められないものが新しく見つかれば、続けて聞きます。
    while [[ $DECIDED -eq 1 ]]; do
      make_plan "${WANTED_STEPS[@]}"
      decide_unrecorded
    done
    show_plan
  fi
  show_local_plan
  show_brew_plan
  if [[ -n "$PLAN_FILE" ]]; then show_other_accounts; fi

  confirm_plan
  if [[ -n "$PLAN_FILE" && $DRY_RUN -eq 0 ]]; then record_unrecorded; fi
}

# 作業の記録に、ほかのアカウントに作ったものがあれば知らせます。1 回の実行で操作するのは、1 つのアカウントだけです。
show_other_accounts() {
  read_fields accounts
  while next_record; do
    UNDECIDED_ITEMS+=("別のアカウント ${RECORD[0]} に作ったもの ${RECORD[1]} 件")
    say ''
    attention "作業の記録には、別のアカウント ${RECORD[0]} に作ったものも ${RECORD[1]} 件あります。今回は消しません。消すときは、CLOUDFLARE_ACCOUNT_ID='${RECORD[0]}' を指定して、もう一度実行してください。"
  done
}

# 消すと確かめたもののうち、記録がないものを記録します。
#   Worker を消すと、ほかのものを setup.sh が作ったと分かる手がかりも消えます。途中で止まっても、次の実行で残りを消せるようにするためです。
record_unrecorded() {
  local index
  read_fields unrecorded
  for ((index = 0; index < ${#FIELDS[@]}; index += 2)); do record_made created "${FIELDS[index]}" "${FIELDS[index + 1]}"; done
}

# ask_again <やめるときの答え>: もう一度試すかどうかを聞きます。端末でないときは、試しません。
ask_again() {
  [[ $INTERACTIVE -eq 1 ]] || return 1
  local answer=''
  printf '原因を直したら、Enter キーを押してください。もう一度試します（%s と入力して Enter）: ' "$1" >&2
  IFS= read -r answer || return 1
  [[ "$answer" != s && "$answer" != S ]]
}

# setup.sh が作ったのかを記録から決められないものを、どうするか聞きます。答えを記録したときは、DECIDED を 1 にします。
DECIDED=0
decide_unrecorded() {
  local key label answer='' delete
  DECIDED=0
  plan_keys all ask
  [[ ${#PLAN_KEYS[@]} -gt 0 ]] || return 0

  say ''
  say 'setup.sh が作ったのかを決められないもの'
  while IFS= read -r key; do note "- $key"; done < <(plan_lines show ask)
  if [[ "$(node "$HELPERS_DIR/store.mjs" made-complete "$STATE_FILE" "${CLOUDFLARE_ACCOUNT_ID:-}")" == yes ]]; then
    # 記録がそろっている環境で決められないのは、証明書だけです。
    note 'Worker のホスト名の証明書は、デプロイのときに Cloudflare が自動で作ります。ダッシュボードで自分の証明書に替えていなければ、setup.sh のデプロイで付いたものです。'
  else
    note 'この環境には、setup.sh の最初の実行からの記録がそろっていません。記録を残さない前のバージョンの setup.sh を使ったか、別のフォルダーから構築した環境です。'
    note 'どれも、setup.sh が使う名前と同じです。setup.sh を使う前に同じ名前のものを作っていなければ、setup.sh が作ったものです。'
  fi

  if [[ $INTERACTIVE -ne 1 || $DRY_RUN -eq 1 ]]; then
    UNDECIDED_ITEMS+=("setup.sh が作ったのかを決められないもの ${#PLAN_KEYS[@]} 件")
    note '決められないので、残します。消してよいときは、--include-unrecorded を付けて実行するか、端末から実行して質問に答えてください。'
    return 0
  fi

  note '1. すべて消す'
  note '2. すべて残す'
  note '3. 1 つずつ決める'
  while true; do
    ask '番号' 2
    case "$REPLY_TEXT" in
      1 | 2 | 3)
        answer="$REPLY_TEXT"
        break
        ;;
    esac
  done
  for key in "${PLAN_KEYS[@]}"; do
    delete=0
    if [[ "$answer" == 1 ]]; then delete=1; fi
    label="$(plan_lines label "$key")"
    case "$answer:${key%%:*}" in
      # 送信元のドメインと宛先は、この構成だけの名前ではありません。ほかの用途で登録したものかもしれないので、1 つずつ聞きます。
      1:sending-domain | 1:address)
        note "${label} は、ほかのメールにも使っていることがあります。"
        if ! ask_yes_no "${label} の登録を消しますか"; then delete=0; fi
        ;;
      3:*) if ask_yes_no "${label} を消しますか"; then delete=1; fi ;;
    esac
    if [[ $delete -eq 1 ]]; then record_made created "${key%%:*}" "${key#*:}"; else record_made kept "${key%%:*}" "${key#*:}"; fi
  done
  DECIDED=1
}

# print_plan <見出し> <行>...: 一覧を表示します。行がなければ、何も表示しません。
print_plan() {
  local title="$1" line
  shift
  [[ $# -gt 0 ]] || return 0
  say ''
  say "$title"
  for line in "$@"; do note "$line"; done
}

show_plan() {
  local -a lines=()
  mapfile -t lines < <(plan_lines show delete)
  print_plan 'Cloudflare から消すもの' "${lines[@]}"
  if [[ ${#lines[@]} -eq 0 ]]; then
    say ''
    say 'Cloudflare に、消すものはありません。'
  fi
  mapfile -t lines < <(plan_lines show unknown)
  print_plan 'Cloudflare にあれば、調べて決めるもの（サインインしていないので、あるかどうかを調べていません）' "${lines[@]}"
  mapfile -t lines < <(plan_lines show revert)
  print_plan 'setup.sh が変える前の状態に戻すもの' "${lines[@]}"
  mapfile -t lines < <(plan_lines show keep)
  print_plan '残すもの' "${lines[@]}"
}

# 消し始める前に確かめます。消すと元に戻せないデータを、先に知らせます。
confirm_plan() {
  local -a lines=()
  if [[ -n "$PLAN_FILE" ]]; then mapfile -t lines < <(plan_lines losses); fi
  if will_run local && [[ -f "$SECRETS_FILE" ]]; then lines+=("署名鍵や仮名の鍵などのシークレット（$SECRETS_FILE）"); fi
  if [[ ${#lines[@]} -gt 0 ]]; then
    print_plan '消すと、次のデータも失われます' "${lines[@]}"
    if [[ "${lines[*]}" == *'D1 データベース'* ]]; then note 'D1 データベースは、消してから 7 日以内なら戻せます。'; fi
    note 'ほかは戻せません。残したいデータは、先に書き出してください。'
  fi

  if [[ $DRY_RUN -eq 1 || $ASSUME_YES -eq 1 ]]; then return 0; fi
  if ! has_local_targets && ! has_cloud_targets; then return 0; fi
  if [[ $INTERACTIVE -ne 1 ]]; then
    die '消す前の確認ができないので、何も消さずに止まりました。' \
      '端末から実行して確認に答えるか、上の一覧のものを消してよければ、--yes を付けて実行してください。'
  fi
  say ''
  ask "上の一覧のものを消してよければ、$CONFIRM_NAME と入力してください（やめるときは、何も入力せずに Enter キー）"
  if [[ "$REPLY_TEXT" != "$CONFIRM_NAME" ]]; then
    note '入力が違うので、何も消さずに終わります。'
    CURRENT_STEP=''
    exit 0
  fi
}

has_cloud_targets() {
  [[ -n "$PLAN_FILE" ]] || return 1
  plan_keys all delete revert
  [[ ${#PLAN_KEYS[@]} -gt 0 ]]
}

# will_run <ID>: その手順を、今回の実行で行うかどうかを返します。まだ始まっていない手順にも使えます。
will_run() {
  if [[ -n "$ONLY_STEP" ]]; then [[ "$ONLY_STEP" == "$1" ]] && return 0 || return 1; fi
  [[ -n "$FROM_STEP" ]] || return 0
  local entry reached=0
  for entry in "${STEPS[@]}"; do
    if [[ "$(step_id_of "$entry")" == "$FROM_STEP" ]]; then reached=1; fi
    if [[ "$(step_id_of "$entry")" == "$1" ]]; then [[ $reached -eq 1 ]] && return 0 || return 1; fi
  done
  return 1
}
