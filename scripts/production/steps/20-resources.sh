#!/usr/bin/env bash
# shellcheck shell=bash
#
# Worker が使うリソースを作る手順です。D1、Queue、R2、Vectorize、AI Gateway、Turnstile を扱います。
# どの手順も、先に今の状態を調べ、まだないものだけを作ります。
# 作ったもの、変えたもの、はじめからあったものは、destroy.sh のために記録します（lib.sh の record_made）。
# setup.sh と destroy.sh が読み込みます。単体では実行しません。

RESOURCE_ID=''       # ensure_named が見つけたか作ったリソースの ID です。--dry-run で作っていないときは空です
RESOURCE_CREATED=0   # ensure_named が今回の実行で作ったときに 1 になります

# ensure_named <記録の種類> <表示名> <調べる関数> <リソースの名前> <作った結果から ID を読む式> <作る cf の引数>...
#   同じ名前のリソースがあれば、それを使います。なければ作ります。
ensure_named() {
  local kind="$1" label="$2" lookup="$3" name="$4" id_expression="$5"
  shift 5
  RESOURCE_ID=''
  RESOURCE_CREATED=0
  if can_lookup; then RESOURCE_ID="$("$lookup" "$name")"; fi
  if [[ -n "$RESOURCE_ID" ]]; then
    record_made found "$kind" "$name" "$RESOURCE_ID"
    kept "$label $name"
    return 0
  fi
  # 作る前に記録します。応答を受け取る前に止まっても、作ったものが記録から漏れないようにするためです。
  record_made created "$kind" "$name"
  until cf_try_change "$@"; do
    # 失敗という応答でも、作られていることがあります。もう一度調べて、あればそれを使います。
    # 直前まではなかったので、今回の実行で作ったものとして記録したままにします。
    local create_error="$CF_ERR"
    RESOURCE_ID="$("$lookup" "$name")"
    if [[ -n "$RESOURCE_ID" ]]; then
      record_made created "$kind" "$name" "$RESOURCE_ID"
      kept "$label $name"
      return 0
    fi
    CF_ERR="$create_error"
    show_cf_failure "$@"
    if ! ask_retry; then
      forget_made "$kind" "$name"
      exit 1
    fi
  done
  if [[ $DRY_RUN -eq 0 ]]; then
    RESOURCE_ID="$(json_query "$CF_OUT" "$id_expression")"
    if [[ -z "$RESOURCE_ID" ]]; then RESOURCE_ID="$("$lookup" "$name")"; fi
    [[ -n "$RESOURCE_ID" ]] || die "作った $label $name の ID を読めませんでした。"
    record_made created "$kind" "$name" "$RESOURCE_ID"
  fi
  RESOURCE_CREATED=1
  changed "$label $name（作成）"
}

# remember_id <記録のキー>: RESOURCE_ID を、作業の記録に残します。あとの手順と運用で使います。
remember_id() {
  [[ -n "$RESOURCE_ID" ]] || return 0
  local known
  known="$(state_get "$1")"
  if [[ "$known" != "$RESOURCE_ID" ]]; then state_set "$1" "$RESOURCE_ID"; fi
}

# ------------------------------------------------------------
# d1: D1 データベースを作り、テーブルを作る
# ------------------------------------------------------------

# apply_migrations <データベースの名前> <ID> <移行ファイルのフォルダー>
#   まだ適用していない移行ファイルだけを適用します。cf d1 migrations は、データベースを名前ではなく ID で指定します。
apply_migrations() {
  local name="$1" id="$2" dir="$3" pending=''
  [[ -d "$dir" ]] || die "移行ファイルのフォルダーがありません: $dir"
  if [[ -z "$id" ]]; then
    note "--dry-run なので実行しません: cf d1 migrations apply <$name の ID> --dir $(quote_args "$dir")"
    changed "D1 データベース $name のテーブル（移行ファイルを適用）"
    return 0
  fi
  if can_lookup && cf_read d1 migrations list "$id" --dir "$dir"; then
    # まだ適用していない移行ファイルの一覧が返ります。応答の形は確かめられていないので、配列を探します。
    pending="$(json_query "$CF_OUT" '(Array.isArray(d) ? d : [d?.migrations, d?.unapplied, d?.pending, d?.result].find(Array.isArray))?.length')"
  fi
  if [[ "$pending" == 0 ]]; then
    kept "D1 データベース $name のテーブル（移行ファイルは適用済み）"
    return 0
  fi
  remember_tables "$name" "$id"
  cf_change d1 migrations apply "$id" --dir "$dir"
  changed "D1 データベース $name のテーブル（移行ファイルを適用）"
}

# list_tables <データベースの ID>: データベースにあるテーブルの名前を、JSON の配列で TABLES_JSON に入れます。
#   SQLite と D1 が内部で使うテーブルは除きます。
TABLES_JSON='[]'
list_tables() {
  cf_must_read d1 query "$1" --body $'{"sql":"SELECT name FROM sqlite_master WHERE type = \'table\' ORDER BY name"}'
  TABLES_JSON="$(json_query "$CF_OUT" 'JSON.stringify((rows[0]?.results ?? []).map(row => row.name).filter(name => !/^(sqlite_|_cf_)/.test(name)))')"
}

# remember_tables <データベースの名前> <ID>
#   はじめからあったデータベースでは、今あるテーブルの名前を記録します。destroy.sh が、データベースを残して、足したテーブルだけを消すためです。
remember_tables() {
  [[ "$(made_origin d1 "$1")" == found ]] || return 0
  list_tables "$2"
  record_made changed d1 "$1" "$2" "{\"tables\":$TABLES_JSON}"
}

step_d1() {
  ensure_named d1 'D1 データベース' lookup_d1_id "$AUTH_DB" 'd?.uuid ?? d?.id' d1 create --name "$AUTH_DB"
  remember_id d1.auth
  apply_migrations "$AUTH_DB" "$RESOURCE_ID" "$WORKERS_DIR/auth/migrations"

  # 監査用のデータベースは、Audit Worker と Monitor Worker が共用します。テーブルは、Audit Worker の移行ファイルで作ります。
  ensure_named d1 'D1 データベース' lookup_d1_id "$AUDIT_DB" 'd?.uuid ?? d?.id' d1 create --name "$AUDIT_DB"
  remember_id d1.audit
  apply_migrations "$AUDIT_DB" "$RESOURCE_ID" "$WORKERS_DIR/audit/migrations"
}

# ------------------------------------------------------------
# queues: Queue を作る
# ------------------------------------------------------------

step_queues() {
  # 監査記録を送る Queue、保存できなかった記録を受ける Queue、運用の指示を送る Queue です。
  ensure_named queue 'Queue' lookup_queue_id "$AUDIT_QUEUE" 'd?.queue_id' queues create --queue-name "$AUDIT_QUEUE"
  remember_id queue.audit
  ensure_named queue 'Queue' lookup_queue_id "$AUDIT_DLQ" 'd?.queue_id' queues create --queue-name "$AUDIT_DLQ"
  remember_id queue.auditDlq
  ensure_named queue 'Queue' lookup_queue_id "$CONTROL_QUEUE" 'd?.queue_id' queues create --queue-name "$CONTROL_QUEUE"
  remember_id queue.control
}

# ------------------------------------------------------------
# r2: 監査記録を置くバケットと、保持と削除のルールを作る
# ------------------------------------------------------------

# 監査記録を消せない期間と、消すまでの期間です。
# 消せない期間が終わってから削除されるように、削除までの期間を 35 日長くしています。
AUDIT_RETAIN_DAYS=365
AUDIT_DELETE_DAYS=400

lookup_bucket() {
  cf_must_read r2 buckets list --name-contains "$1" --per-page 1000
  json_query "$CF_OUT" "rows.find(row => row.name === $(js_string "$1"))?.name"
}

# bucket_rule_plan <lock|lifecycle> <ルールの ID> <秒数>: 今の設定と比べた結果を BUCKET_PLAN に入れます。
#   同じ ID のルールがすでにあれば、その内容を BUCKET_RULE_BEFORE に入れます。
BUCKET_PLAN=''
BUCKET_RULE_BEFORE=''
bucket_rule_plan() {
  local kind="$1" current=''
  local group=locks
  [[ "$kind" == lifecycle ]] && group=lifecycle
  if can_lookup && [[ -n "$RESOURCE_ID" ]]; then
    cf_must_read r2 buckets "$group" get "$AUDIT_BUCKET"
    current="$CF_OUT"
  fi
  BUCKET_PLAN="$(printf '%s' "$current" | node "$HELPERS_DIR/bucket-rules.mjs" "$kind" "$2" "$3")" || die 'バケットのルールを組み立てられませんでした。'
  BUCKET_RULE_BEFORE="$(json_query "$current" "d?.rules?.find(rule => rule.id === $(js_string "$2"))")"
}

# ensure_bucket_rule <lock|lifecycle> <表示名> <ルールの ID> <日数>
ensure_bucket_rule() {
  local kind="$1" label="$2" rule_id="$3" days="$4"
  local seconds=$((days * 86400)) group=locks
  [[ "$kind" == lifecycle ]] && group=lifecycle

  bucket_rule_plan "$kind" "$rule_id" "$seconds"
  if json_true "$BUCKET_PLAN" 'd.changed === false'; then
    kept "$label"
    return 0
  fi
  local body record="$AUDIT_BUCKET/$kind/$rule_id"
  body="$(json_query "$BUCKET_PLAN" 'd.body')"
  # はじめからあったバケットを使うときに、destroy.sh がこのルールだけを外せるように記録します。
  if [[ -z "$BUCKET_RULE_BEFORE" ]]; then record_made created bucket-rule "$record"; else record_made changed bucket-rule "$record" '' "$BUCKET_RULE_BEFORE"; fi
  # ルールの一覧をまるごと置き換える操作なので、端末でない実行では --force が必要です。ほかのルールは、本文に入れて残します。
  if cf_try_change r2 buckets "$group" replace "$AUDIT_BUCKET" --force --body "$body"; then
    if [[ $DRY_RUN -eq 0 ]]; then
      bucket_rule_plan "$kind" "$rule_id" "$seconds"
      if ! json_true "$BUCKET_PLAN" 'd.changed === false'; then
        attention "$label を送信しましたが、読み直した設定に反映されていません。ダッシュボードでバケット $AUDIT_BUCKET の設定を確かめてください。"
        return 0
      fi
    fi
    changed "$label"
    return 0
  fi

  show_cf_failure r2 buckets "$group" replace "$AUDIT_BUCKET" --force --body "$body"
  local operation
  if [[ "$kind" == lock ]]; then
    operation="3. Bucket lock rules の項目でルールを足し、すべてのオブジェクトを対象に、保持する期間を ${days} 日にします。"
  else
    operation="3. Object lifecycle rules の項目でルールを足し、すべてのオブジェクトを対象に、作成から ${days} 日たったら削除する設定にします。"
  fi
  manual_step "r2-$kind" later '' "$label を、ダッシュボードで設定する" \
    "監査記録を置くバケット $AUDIT_BUCKET に、$label を設定します。" \
    'スクリプトは cf コマンドで設定を送りましたが、Cloudflare が受け付けませんでした（上のエラー）。
cf コマンドに渡す本文の形を、手元で確かめられていないためです。' \
    'https://dash.cloudflare.com/?to=/:account/r2/overview' \
    "1. 上のページで、バケット $AUDIT_BUCKET を開きます。
2. Settings を開きます。
$operation" \
    'スクリプトからは確かめられません。設定を済ませたことを、スクリプトに伝えてください。'
}

# R2 を使えるかどうかを返します。R2 は、アカウントで有効にするまで使えません。
r2_is_enabled() {
  cf_read r2 buckets list --per-page 1
}

ensure_r2_enabled() {
  can_lookup || return 0
  if r2_is_enabled; then return 0; fi
  show_cf_failure r2 buckets list --per-page 1
  manual_step r2-enable blocking r2_is_enabled 'R2 を使えるようにする' \
    '監査記録を、R2 のバケットに保存します。
R2 は、アカウントで 1 回だけ、利用の申し込み（R2 subscription）を済ませると使えるようになります。
毎月の無料枠があり、超えた分だけ料金がかかります。
  料金の出典: https://developers.cloudflare.com/r2/pricing/' \
    '申し込みでは、本人が支払い方法と内容を確かめて確定する必要があります。
バケットの一覧を取得できなかったので（上のエラー）、申し込みが済んでいない可能性があります。
権限のエラーが出ているときは、サインインのしかたか、API トークンの Workers R2 Storage の権限を見直してください。' \
    'https://dash.cloudflare.com/?to=/:account/r2/overview' \
    '1. 上のページを開きます。
2. 画面の案内に従って、申し込みを確定します。バケットは、このあとでスクリプトが作ります。
  詳しい手順: https://developers.cloudflare.com/r2/get-started/' \
    'スクリプトが cf r2 buckets list で、バケットの一覧を取得できることを確かめます。'
}

step_r2() {
  ensure_r2_enabled
  ensure_named bucket 'R2 バケット' lookup_bucket "$AUDIT_BUCKET" 'd?.name' r2 buckets create --name "$AUDIT_BUCKET"
  # バケットは、名前がそのまま ID です。--dry-run でまだ作っていないときは、ルールを「まだない」ものとして表示します。
  ensure_bucket_rule lock "監査記録を ${AUDIT_RETAIN_DAYS} 日のあいだ消せなくするルール（Bucket Lock）" "$AUDIT_BUCKET-retain-${AUDIT_RETAIN_DAYS}d" "$AUDIT_RETAIN_DAYS"
  ensure_bucket_rule lifecycle "監査記録を ${AUDIT_DELETE_DAYS} 日たったら消すルール（ライフサイクル）" "$AUDIT_BUCKET-delete-${AUDIT_DELETE_DAYS}d" "$AUDIT_DELETE_DAYS"
}

# ------------------------------------------------------------
# vectorize: Vectorize のインデックスを作り、ベクトルを登録する
# ------------------------------------------------------------

# 1 回に送る行数です。cf は、渡したファイルを 1 回のリクエストで送ります。大きいファイルは、分けてから送ります。
VECTOR_BATCH_LINES=1000

# すべてのインデックスの NDJSON があるかどうかを返します。
vector_files_exist() {
  local file
  while IFS= read -r file || [[ -n "$file" ]]; do
    [[ -f "$file" ]] || return 1
  done < <(json_query "$STACK_JSON" 'd.indexes.map(index => index.file).join("\n")')
  return 0
}

# 資料のデータを作るスクリプト（workers/api/scripts/build-vectors.ts）を実行します。
#   data/ への書き出しと、前回の結果の再利用は、このスクリプトが行います。
build_vectors() {
  BUILD_CF_BIN="$CF_BIN" BUILD_CF_CWD="$REPO_ROOT" run_ts "$WORKERS_DIR/api/scripts/build-vectors.ts" "$1"
}

# 利用者が rag.config.ts の root で指定した収集元のディレクトリに、ファイルがあることを確かめます。
#   なければ指定のしかたを案内し、端末では、指定されるのを待ちます。確かめられなければ 0 以外を返します。
check_sources() {
  until build_vectors sources; do
    note '登録する資料のディレクトリを、次のように指定してください。'
    note '  1. rag.config.ts の root に、資料を置いたディレクトリを書きます。絶対パスか、rag.config.ts があるディレクトリからの相対パスで指定します。'
    note '  2. 集めるファイルを変えるときは include と exclude を、保存先のインデックスを変えるときは classify を書き換えます。'
    note '  3. 項目の説明は、README.md の「設定ファイル rag.config.ts の項目」にあります。'
    [[ $INTERACTIVE -eq 1 ]] || return 1
    ask '保存したら Enter キーを押してください（あとで行うときは s と入力して Enter）'
    if [[ "$REPLY_TEXT" == s || "$REPLY_TEXT" == S ]]; then return 1; fi
  done
}

# 資料を分割して埋め込みを計算し、data/ にインデックスごとの NDJSON を書き出します。用意できなければ 0 以外を返します。
#   はじめは cf ai run を使います。使えないときは、端末では Workers AI の API トークンを受け取って続けます。
#   途中で止まっても、計算の済んだ分は残ります。次の実行では、残りだけを計算します。
create_vector_files() {
  local status guided=0
  note '資料のデータ（data/ の NDJSON）を作ります。'
  check_sources || return 1
  note 'Workers AI で埋め込みを計算します。資料の量に応じた料金がかかります。無料枠と単価は次のページにあります。'
  note '  https://developers.cloudflare.com/workers-ai/platform/pricing/'
  while true; do
    status=0
    # 案内を見て rag.config.ts を書き換えると、作るファイルの名前も変わることがあるので、読み直してから記録します。
    load_stack
    record_data_files
    build_vectors build || status=$?
    if [[ $status -eq 0 ]]; then return 0; fi
    [[ $INTERACTIVE -eq 1 ]] || return 1
    if [[ $status -ne 4 ]]; then
      ask_retry || return 1
      continue
    fi
    # 終了コード 4 は、Workers AI を呼び出せなかったことを表します。
    if [[ $guided -eq 0 ]]; then
      note 'cf から Workers AI を呼び出せなかったので（上のエラー）、Workers AI の API トークンを使います。'
      note '開くページ: https://dash.cloudflare.com/?to=/:account/ai/workers-ai'
      note '  1. Use REST API を選びます。'
      note '  2. Create a Workers AI API Token を選び、内容を変えずに Create API Token を選びます。'
      note '  3. Copy API Token で、トークンをコピーします。'
      note '通信のエラーなど、トークンと関係のない原因のときは、直してから何も入力せずに Enter キーを押すと、cf でもう一度試します。'
      guided=1
      state_set guided.workers-ai-token yes
    fi
    ask_hidden 'Workers AI の API トークン（入力した文字は表示されません。あとで行うときは s）'
    if [[ "$REPLY_TEXT" == s || "$REPLY_TEXT" == S ]]; then return 1; fi
    # この実行のあいだだけ使います。ファイルには書きません。
    export WORKERS_AI_API_TOKEN="$(trim "$REPLY_TEXT")"
    REPLY_TEXT=''
  done
}

# 一覧で 1 回に取得するベクトルの数です。取得できる数の上限に合わせています。
#   https://developers.cloudflare.com/vectorize/platform/limits/
CLEAR_PAGE_SIZE=1000
# 1 回に削除するベクトルの数です。100 件を超える ID を渡すと、削除がエラーになります。
CLEAR_DELETE_SIZE=100

# confirm_reset <インデックスの名前>...: 登録済みの資料を削除してよいかを確かめます。やめると答えたときは 0 以外を返します。
confirm_reset() {
  local name
  note 'RAG_RESET_VECTORS=1 が指定されています。次のインデックスに登録済みの資料をすべて削除してから、rag.config.ts の内容で登録し直します。'
  for name in "$@"; do note "  $name"; done
  if [[ $DRY_RUN -eq 1 ]]; then return 0; fi
  note 'インデックスの資料を削除してから登録が済むまで、API はそのインデックスの資料を見つけられません。'
  if confirm '登録済みの資料を削除して、登録し直しますか'; then return 0; fi
  if [[ $INTERACTIVE -eq 1 ]]; then return 1; fi
  die '端末でない実行では、確認の質問ができません。' '内容を確かめたうえで、--yes を付けて実行してください。' \
    "  RAG_RESET_VECTORS=1 $SETUP_COMMAND --yes --step vectorize"
}

# clear_vectors <インデックスの名前>: 登録済みのベクトルをすべて削除し、なくなるまで待ちます。
#   インデックスは残します。デプロイ済みの API Worker が、同じ名前で作り直したインデックスを使えるかどうかを、確かめられていないためです。
clear_vectors() {
  local index="$1" cursor='' body count size total=0
  local -a page=() bodies=()
  if [[ $DRY_RUN -eq 1 ]]; then
    note "--dry-run なので実行しません: cf vectorize vectors bulk-delete --index-name $index --body <登録済みの ID を ${CLEAR_DELETE_SIZE} 件ごとに分けたもの>"
    changed "ベクトルの削除 $index"
    return 0
  fi
  # 途中で止まっても、次の実行で送信をやり直せるように、削除を始める前に、前回送ったファイルの記録を消します。
  state_set "vectorize.$index.sha256" ''
  while true; do
    page=(vectorize vectors list --index-name "$index" --result-count "$CLEAR_PAGE_SIZE")
    if [[ -n "$cursor" ]]; then page+=(--cursor "$cursor"); fi
    cf_must_read "${page[@]}"
    json_assign "$CF_OUT" count=d.vectors.length cursor='d.isTruncated ? d.nextCursor : ""'
    # 削除に渡す本文を、1 行に 1 回分ずつ作ります。
    mapfile -t bodies < <(json_query "$CF_OUT" "d.vectors.flatMap((_, start, all) => start % $CLEAR_DELETE_SIZE ? [] : [JSON.stringify({ ids: all.slice(start, start + $CLEAR_DELETE_SIZE).map(vector => vector.id) })]).join('\n')")
    for body in "${bodies[@]}"; do
      size=$((count < CLEAR_DELETE_SIZE ? count : CLEAR_DELETE_SIZE))
      until cf_try_change vectorize vectors bulk-delete --index-name "$index" --body "$body"; do
        # ID の一覧は長いので、件数だけを表示します。
        show_cf_failure vectorize vectors bulk-delete --index-name "$index" --body "<${size} 件の ID>"
        ask_retry || exit 1
      done
      total=$((total + size))
      count=$((count - size))
    done
    [[ -n "$cursor" ]] || break
  done
  if [[ $total -gt 0 ]]; then wait_until_cleared "$index"; fi
  state_set "vectorize.$index.clearing" ''
  if [[ $total -gt 0 ]]; then
    changed "ベクトルの削除 $index（${total} 件）"
  else
    kept "ベクトルの削除 $index（登録済みの資料がないので、削除しません）"
  fi
}

# wait_until_cleared <インデックスの名前>: 削除が反映されて、一覧が空になるまで待ちます。
#   Vectorize の削除は、受け付けられたあとで反映されます。反映される前に同じ ID のベクトルを送ると、それも消えるおそれがあります。
wait_until_cleared() {
  local index="$1" limit="${RAG_CLEAR_WAIT_SECONDS:-600}" interval="${RAG_CLEAR_INTERVAL_SECONDS:-5}" started=$SECONDS
  note "$index の資料の削除が反映されるのを待ちます（最長で ${limit} 秒）。"
  while true; do
    # カーソルを付けずに取得すると、その時点の一覧が返ります。
    cf_must_read vectorize vectors list --index-name "$index" --result-count 1
    if json_true "$CF_OUT" 'd?.vectors?.length === 0'; then return 0; fi
    if [[ $((SECONDS - started)) -ge $limit ]]; then
      die "$index の資料の削除が、${limit} 秒たっても反映されませんでした。" \
        '時間をおいてから、下のコマンドを実行してください。残りの削除と登録が続けて行われます。' \
        '待つ時間は、RAG_CLEAR_WAIT_SECONDS に秒数を指定すると変えられます。'
    fi
    sleep "$interval"
  done
}

# list_vector_ids <インデックスの名前> <ファイル>: インデックスにあるベクトルの ID を、1 行に 1 つずつ、JSON の文字列でファイルに書きます。
#   読めなければ 0 以外を返します。失敗したコマンドは、LIST_ARGUMENTS に残ります。
declare -a LIST_ARGUMENTS=()
list_vector_ids() {
  local index="$1" file="$2" cursor=''
  : >"$file"
  while true; do
    LIST_ARGUMENTS=(vectorize vectors list --index-name "$index" --result-count "$CLEAR_PAGE_SIZE")
    if [[ -n "$cursor" ]]; then LIST_ARGUMENTS+=(--cursor "$cursor"); fi
    cf_read "${LIST_ARGUMENTS[@]}" || return 1
    json_query "$CF_OUT" '((d?.result ?? d)?.vectors ?? []).map(({ id }) => `${JSON.stringify(id)}\n`).join("")' >>"$file" || return 1
    cursor="$(json_query "$CF_OUT" '(d?.result ?? d)?.isTruncated ? (d.result ?? d).nextCursor : ""')" || return 1
    if [[ -z "$cursor" ]]; then return 0; fi
  done
}

# record_added_vectors <インデックスの名前> <NDJSON のファイル>: はじめからあったインデックスに、これから足すベクトルの ID を残します。
#   インデックスにすでにある ID は除きます。destroy.sh は、残した ID のベクトルだけを消します。
record_added_vectors() {
  local index="$1" file="$2" listed="$WORK_TMP/vectors-in-$1.txt" count
  note "インデックス $index は、はじめからありました。足したベクトルだけをあとで消せるように、今あるベクトルの ID を調べます。"
  until list_vector_ids "$index" "$listed"; do
    show_cf_failure "${LIST_ARGUMENTS[@]}"
    ask_retry || exit 1
  done
  count="$(node "$HELPERS_DIR/vectors.mjs" add "$file" "$listed" "$STATE_DIR/added-vectors-$index.json")" || die "足すベクトルの ID を、$STATE_DIR に残せませんでした。"
  rm -f "$listed"
  if [[ "$count" -gt 0 ]]; then record_made changed index "$index" '' '{"vectors":"added"}'; fi
}

# upload_vectors <インデックスの名前> <NDJSON のファイル> <前回と同じファイルでも送信するなら 1>
upload_vectors() {
  local index="$1" file="$2" force="$3" digest known count=0 batch
  if [[ ! -s "$file" ]]; then
    kept "ベクトルの登録 $index（対象の資料がないので、送信しません）"
    return 0
  fi
  digest="$(openssl dgst -sha256 -r "$file" | cut -d' ' -f1)"
  known="$(state_get "vectorize.$index.sha256")"
  if [[ "$force" -eq 0 && "$digest" == "$known" ]]; then
    kept "ベクトルの登録 $index（前回と同じファイルなので、送信しません）"
    return 0
  fi
  if [[ $DRY_RUN -eq 1 ]]; then
    note "--dry-run なので実行しません: cf vectorize vectors upsert $index --file <$file を ${VECTOR_BATCH_LINES} 行ごとに分けたファイル>"
    changed "ベクトルの登録 $index"
    return 0
  fi
  local -a batches=()
  mapfile -t batches < <(run_ts "$WORKERS_DIR/api/scripts/ndjson-batches.ts" "$file" "$WORK_TMP/vectors-$index" "$VECTOR_BATCH_LINES")
  [[ ${#batches[@]} -gt 0 ]] || die "登録するベクトルがありません: $file"
  case "$(made_origin index "$index")" in found | changed) record_added_vectors "$index" "$file" ;; esac
  for batch in "${batches[@]}"; do
    cf_change vectorize vectors upsert "$index" --file "$batch"
    count=$((count + 1))
  done
  rm -rf "$WORK_TMP/vectors-$index"
  state_set "vectorize.$index.sha256" "$digest"
  if [[ $count -eq 1 ]]; then
    changed "ベクトルの登録 $index（送信）"
  else
    changed "ベクトルの登録 $index（${count} 回に分けて送信）"
  fi
}

# data_file_names: 資料のデータを置くフォルダーと、その中のファイルのパスを、1 行に 1 つずつ出力します。
#   models.json と .partial は、build-vectors.ts が NDJSON と同じフォルダーに書くファイルです。
data_file_names() {
  json_query "$STACK_JSON" "(() => {
    const files = d.indexes.map(index => index.file)
    const dirs = [...new Set(files.map(file => file.slice(0, file.lastIndexOf('/'))))]
    return [...dirs, ...files.flatMap(file => [file, file + '.partial']), ...dirs.map(dir => dir + '/models.json')].join('\\n')
  })()"
}

# record_data_files: 資料のデータのうち、まだないファイルを、setup.sh が作るものとして記録します。
#   destroy.sh が、setup.sh の作ったファイルだけを消すためです。作る途中で止まっても消せるように、作る前に記録します。
record_data_files() {
  local file
  while IFS= read -r file || [[ -n "$file" ]]; do
    if [[ ! -e "$file" ]]; then record_made created data "${file#"$REPO_ROOT/"}"; fi
  done < <(data_file_names)
}

step_vectorize() {
  local existing='[]' count index name file found force data_ready=1 reset=0 clearing
  local -a reset_names=()
  if can_lookup; then
    cf_must_read vectorize list
    existing="$(json_query "$CF_OUT" 'rows')"
  fi

  # 削除してよいかは、何も変えないうちに確かめます。削除するのは、ここで表示したインデックスの資料だけです。
  if [[ "${RAG_RESET_VECTORS:-}" == 1 ]]; then
    reset=1
    mapfile -t reset_names < <(json_query "$STACK_JSON" "d.indexes.map(index => index.vectorize).filter(name => $existing.some(row => row.name === name)).join('\n')")
    if [[ ${#reset_names[@]} -gt 0 ]] && ! confirm_reset "${reset_names[@]}"; then
      reset=0
      reset_names=()
      skipped '登録済みの資料の削除と、登録し直し'
    fi
  fi

  if [[ $reset -eq 1 || "${RAG_REBUILD_VECTORS:-}" == 1 ]] || ! vector_files_exist; then
    if [[ $DRY_RUN -eq 1 ]]; then
      changed '資料のデータ（収集元のファイルを分割し、Workers AI で埋め込みを計算して、data/ に書き出し）'
    elif create_vector_files; then
      changed '資料のデータ（data/ に書き出し）'
    else
      data_ready=0
    fi
    # 案内を見て rag.config.ts を書き換えると、インデックスの名前も変わることがあります。Worker の設定と食い違わないように読み直します。
    load_stack
  else
    note 'data/ にある資料のデータを使います。rag.config.ts の root などを変えたときは、RAG_RESET_VECTORS=1 を付けて実行すると、今の設定で登録し直せます。'
  fi
  count="$(json_query "$STACK_JSON" 'd.indexes.length')"

  # 削除するインデックスを、はじめにすべて記録します。途中で止まっても、次の実行で残りをすべて続けられるようにするためです。
  if [[ $data_ready -eq 1 && ${#reset_names[@]} -gt 0 ]]; then
    while IFS= read -r name || [[ -n "$name" ]]; do
      if in_list "$name" "${reset_names[@]}"; then state_set "vectorize.$name.clearing" 1; fi
    done < <(json_query "$STACK_JSON" 'd.indexes.map(index => index.vectorize).join("\n")')
  fi

  for ((index = 0; index < count; index++)); do
    json_assign "$STACK_JSON" name="d.indexes[$index].vectorize" file="d.indexes[$index].file"
    found="$(json_query "$existing" "d.find(row => row.name === $(js_string "$name"))")"
    force=0
    clearing="$(state_get "vectorize.$name.clearing")"
    if [[ -n "$found" ]]; then
      if ! json_true "$found" "d.config?.dimensions === $VECTOR_DIMENSIONS && d.config?.metric === 'cosine'"; then
        die "Vectorize のインデックス $name は、次元数か距離の計算方法が設定と違います。" \
          "必要な設定: 次元数 ${VECTOR_DIMENSIONS}、計算方法 cosine。今の設定: $(json_query "$found" 'JSON.stringify(d.config ?? {})')" \
          'インデックスの次元数と計算方法は、作ったあとでは変えられません。' \
          'RAG_INDEX_GENERATION に新しい値（例: v2）を設定すると、名前の末尾にその値が付いた新しいインデックスを作ります。'
      fi
      record_made found index "$name"
      kept "Vectorize のインデックス $name"
      # 新しいデータを用意できたときだけ削除します。前回の実行で削除が途中で止まったインデックスも、ここで続けます。
      if [[ $data_ready -eq 1 ]] && { [[ "$clearing" == 1 ]] || in_list "$name" "${reset_names[@]}"; }; then
        if ! in_list "$name" "${reset_names[@]}"; then note "前回の実行で、$name の資料の削除が済んでいません。続きを行います。"; fi
        clear_vectors "$name"
        force=1
      fi
    else
      # メタデータのインデックスは作りません。API は、メタデータで絞り込む検索をしないためです。
      cf_create index "$name" vectorize create --name "$name" --index-config-dimensions "$VECTOR_DIMENSIONS" --index-config-metric cosine
      changed "Vectorize のインデックス $name（作成）"
      if [[ -n "$clearing" ]]; then state_set "vectorize.$name.clearing" ''; fi
      force=1
    fi
    if [[ -f "$file" && $data_ready -eq 1 ]]; then
      upload_vectors "$name" "$file" "$force"
    elif [[ $DRY_RUN -eq 1 ]]; then
      changed "ベクトルの登録 $name"
    else
      note "登録するデータがまだありません: $file"
    fi
  done

  if [[ $data_ready -eq 1 ]]; then return 0; fi
  # 資料のデータがなくても、ほかの構築は進められます。残っている作業として記録し、先へ進みます。
  say ''
  say 'あとで行う作業: API が検索する資料を登録する'
  if [[ ${#reset_names[@]} -gt 0 ]]; then
    note '資料のデータを作れなかったので、登録済みの資料は削除していません。API は、前に登録した資料を検索します。'
  else
    note '資料のデータを作れなかったので、Vectorize にはまだ登録していません。登録するまでは、API は質問に合う資料を見つけられません。'
  fi
  note '上のエラーの原因を直してから、次のコマンドを実行してください。計算の済んだ分は、計算し直しません。'
  if [[ $reset -eq 1 ]]; then
    note "  RAG_RESET_VECTORS=1 $SETUP_COMMAND --step vectorize"
  else
    note "  $SETUP_COMMAND --step vectorize"
  fi
  MANUAL_ITEMS+=('vector-data|API が検索する資料を登録する')
}

# ------------------------------------------------------------
# ai-gateway: AI Gateway を作る
# ------------------------------------------------------------

lookup_gateway() {
  cf_must_read ai-gateway gateways list --search "$1"
  json_query "$CF_OUT" "rows.find(row => row.id === $(js_string "$1"))"
}

step_ai_gateway() {
  local found='' body
  if can_lookup; then found="$(lookup_gateway "$AI_GATEWAY")"; fi

  if [[ -z "$found" ]]; then
    # 認証を有効に、キャッシュを無効に、ログの保存を無効にします。レート制限は使いません（0 は無効を表します）。
    body="$(node -e 'console.log(JSON.stringify({ id: process.argv[1], authentication: true, cache_ttl: 0, cache_invalidate_on_update: false, collect_logs: false, rate_limiting_interval: 0, rate_limiting_limit: 0, rate_limiting_technique: "fixed" }))' "$AI_GATEWAY")"
    cf_create gateway "$AI_GATEWAY" ai-gateway gateways create --body "$body"
    changed "AI Gateway $AI_GATEWAY（作成。認証は有効、キャッシュとログの保存は無効）"
  elif json_true "$found" 'd.authentication === true && d.collect_logs === false && !d.cache_ttl'; then
    record_made found gateway "$AI_GATEWAY"
    kept "AI Gateway $AI_GATEWAY（認証は有効、キャッシュとログの保存は無効）"
  else
    # 3 つの設定だけを直します。レート制限などのほかの設定は、今の値をそのまま送ります。
    body="$(json_query "$found" '({ id: d.id, authentication: true, cache_ttl: 0, collect_logs: false, cache_invalidate_on_update: d.cache_invalidate_on_update ?? false, rate_limiting_interval: d.rate_limiting_interval ?? 0, rate_limiting_limit: d.rate_limiting_limit ?? 0, rate_limiting_technique: d.rate_limiting_technique ?? "fixed" })')"
    record_made changed gateway "$AI_GATEWAY" '' "$(json_query "$found" 'JSON.stringify({ authentication: d.authentication ?? false, cache_ttl: d.cache_ttl ?? 0, collect_logs: d.collect_logs ?? false })')"
    cf_change ai-gateway gateways update "$AI_GATEWAY" --body "$body"
    changed "AI Gateway $AI_GATEWAY（認証を有効、キャッシュとログの保存を無効に変更）"
  fi

  note 'API Worker は、Workers AI を、この AI Gateway を通して呼び出します。TypeSafe AI と Anthropic の API は、直接呼び出します。'
  note '利用者ごとの利用額の上限（Policies）は、このスクリプトでは設定しません。使うときは、次のページで設定してください。'
  note '  https://dash.cloudflare.com/?to=/:account/ai/ai-gateway'
}

# ------------------------------------------------------------
# turnstile: ログイン画面の Turnstile ウィジェットを作る
# ------------------------------------------------------------

# ウィジェットのシークレットを、保管ファイルに入れます。応答にシークレットがなければ 0 以外を返します。
save_turnstile_secret() {
  local json="$1" status
  json_true "$json" 'typeof d?.secret === "string" && d.secret !== ""' || return 1
  # シークレットは、コマンドの引数に出さずに、標準入力で渡します。
  status="$(json_query "$json" 'd.secret' | node "$HELPERS_DIR/store.mjs" secret-set "$SECRETS_FILE" TURNSTILE_SECRET)" || die 'Turnstile のシークレットを保管できませんでした。'
  [[ "$status" == kept ]] || note 'Turnstile のシークレットを、シークレットの保管ファイルに入れました。'
}

# cf からシークレットを取得できないときに、ダッシュボードでコピーした値を受け取って保管します。
ask_turnstile_secret() {
  note "ウィジェット $1 のシークレットを、cf からは取得できませんでした。ダッシュボードでコピーした値を入力します。"
  note '開くページ: https://dash.cloudflare.com/?to=/:account/turnstile'
  note "  1. ウィジェット $1 の設定を開きます。"
  note '  2. Secret Key の値をコピーします。'
  REPLY_TEXT=''
  while [[ -z "$REPLY_TEXT" ]]; do ask_hidden 'Turnstile の Secret Key（入力した文字は表示されません）'; done
  printf '%s' "$(trim "$REPLY_TEXT")" | node "$HELPERS_DIR/store.mjs" secret-set "$SECRETS_FILE" TURNSTILE_SECRET >/dev/null || die 'Turnstile のシークレットを保管できませんでした。'
  REPLY_TEXT=''
  note 'Turnstile のシークレットを、シークレットの保管ファイルに入れました。'
}

step_turnstile() {
  local name="$PREFIX-login" site_key found='' body
  site_key="$(setting RAG_TURNSTILE_SITE_KEY)"

  if can_lookup; then
    if [[ -n "$site_key" ]]; then
      if cf_read turnstile widgets get "$site_key"; then found="$CF_OUT"; fi
      if [[ -z "$found" ]]; then
        attention "RAG_TURNSTILE_SITE_KEY のウィジェットが見つかりません。同じ名前のウィジェットを探し、なければ作ります。"
        site_key=''
      fi
    fi
    if [[ -z "$found" ]]; then
      cf_must_read turnstile widgets list --per-page 1000
      site_key="$(json_query "$CF_OUT" "rows.find(row => row.name === $(js_string "$name"))?.sitekey")"
      if [[ -n "$site_key" ]]; then
        cf_must_read turnstile widgets get "$site_key"
        found="$CF_OUT"
      fi
    fi
  fi

  if [[ -n "$found" ]]; then
    # RAG_TURNSTILE_SITE_KEY で別の名前のウィジェットを指定しているときは、その名前で記録します。
    name="$(json_query "$found" 'd.name')"
    if json_true "$found" "(d.domains ?? []).includes($(js_string "$AUTH_HOST"))"; then
      record_made found widget "$name" "$site_key"
      kept "Turnstile ウィジェット $name"
    else
      record_made changed widget "$name" "$site_key" "$(json_query "$found" "JSON.stringify({ added: $(js_string "$AUTH_HOST") })")"
      # ログイン画面のホスト名が変わったので、ウィジェットが使えるホスト名に足します。
      body="$(json_query "$found" "({ name: d.name, mode: d.mode, domains: [...(d.domains ?? []), $(js_string "$AUTH_HOST")] })")"
      cf_change turnstile widgets update "$site_key" --body "$body"
      changed "Turnstile ウィジェット $name（$AUTH_HOST を追加）"
    fi
    if [[ $DRY_RUN -eq 0 && -z "${RAG_SECRET_TURNSTILE_SECRET:-}" ]] && ! secret_has TURNSTILE_SECRET && ! save_turnstile_secret "$found"; then
      if [[ $INTERACTIVE -eq 1 ]]; then
        ask_turnstile_secret "$name"
      else
        attention "Turnstile のシークレットを取得できませんでした。ダッシュボードでウィジェット $name のシークレットを確かめ、環境変数 RAG_SECRET_TURNSTILE_SECRET に入れてから secrets の手順を実行してください。"
      fi
    fi
  else
    # 管理モード（managed）は、必要なときだけ利用者に確認を求めます。配列を含むので、本文は JSON で渡します。
    body="$(node -e 'console.log(JSON.stringify({ name: process.argv[1], domains: [process.argv[2]], mode: "managed" }))' "$name" "$AUTH_HOST")"
    cf_create widget "$name" turnstile widgets create --body "$body"
    if [[ $DRY_RUN -eq 0 ]]; then
      site_key="$(json_query "$CF_OUT" 'd?.sitekey')"
      [[ -n "$site_key" ]] || die '作った Turnstile ウィジェットのサイトキーを読めませんでした。'
      record_made created widget "$name" "$site_key"
      save_turnstile_secret "$CF_OUT" || die '作った Turnstile ウィジェットのシークレットを読めませんでした。'
    fi
    changed "Turnstile ウィジェット $name（作成。ホスト名は $AUTH_HOST）"
  fi

  # サイトキーは公開してよい値です。Auth Worker の設定に渡すので、production.env に書きます。
  if [[ -n "$site_key" && "$(setting RAG_TURNSTILE_SITE_KEY)" != "$site_key" ]]; then
    save_setting RAG_TURNSTILE_SITE_KEY "$site_key"
  fi
}
