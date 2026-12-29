# shellcheck shell=bash
#
# Cloudflare のリソースと設定を消す手順です。
# どの手順も、消す直前に今の状態を調べ、setup.sh が作ったものだけを消します。
# 1 つを消せなくても止まらずに、ほかのものを消します。消せなかったものは、最後にまとめて表示します。
# destroy.sh が読み込みます。単体では実行しません。

# 失敗した操作を、時間をおいて試し直す間隔（秒）と回数です。
# Worker を消した直後などは、Cloudflare の中で反映が終わるまで、次の操作が失敗することがあります。
RETRY_SECONDS="${RAG_DESTROY_RETRY_SECONDS:-5}"
RETRY_COUNT=3
# バケットを空にするジョブの状態を調べる間隔と、待つ時間の上限（秒）です。
JOB_POLL_SECONDS="${RAG_DESTROY_JOB_POLL_SECONDS:-10}"
JOB_WAIT_SECONDS="${RAG_DESTROY_JOB_WAIT_SECONDS:-3600}"

# run_targets <手順>: その手順で消すものを調べ、1 つずつ消します。
run_targets() {
  local step="$1" key command
  # --dry-run では何も変わらないので、plan の手順で調べた結果をそのまま使います。
  if [[ $DRY_RUN -eq 0 ]]; then make_plan "$step"; fi
  while show_problems "$step"; do
    if ask_again 'この分をあとにして先へ進むときは s'; then
      make_plan "$step"
      continue
    fi
    for command in "${PROBLEM_COMMANDS[@]}"; do failed "調べられなかったので、消していないものがあります: $command"; done
    break
  done

  plan_keys "$step" unknown
  if [[ ${#PLAN_KEYS[@]} -gt 0 ]]; then note "サインインすると、記録がないもの ${#PLAN_KEYS[@]} 件があるかどうかを調べます。"; fi
  plan_keys "$step" delete revert
  if [[ ${#PLAN_KEYS[@]} -eq 0 ]]; then
    note '消すものはありません。'
    return 0
  fi
  local -a keys=("${PLAN_KEYS[@]}")
  for key in "${keys[@]}"; do run_target "$step" "$key"; done
}

# run_target <手順> <キー>: 1 つの対象を消すか、元に戻します。
#   失敗したら調べ直します。すでになくなっていれば、消えたものとして扱います。
run_target() {
  local step="$1" key="$2" attempt=1 status
  while true; do
    status=0 TARGET_ATTEMPT="$attempt"
    apply_target "$step" "$key" || status=$?
    case "$status" in
      0)
        if [[ "$TARGET_ACTION" == revert ]]; then restored "$TARGET_LABEL"; else removed "$TARGET_LABEL"; fi
        return 0
        ;;
      # 調べ直したときに、すでになくなっていました。
      2)
        if [[ $attempt -gt 1 ]]; then removed "$TARGET_LABEL"; fi
        return 0
        ;;
    esac
    if [[ $attempt -ge $RETRY_COUNT ]]; then
      show_cf_failure "${TARGET_COMMAND[@]}"
      if ! ask_again 'これをあとにして先へ進むときは s'; then
        failed "消せませんでした: $TARGET_LABEL"
        FAILED_COMMANDS+=("cf $(quote_args "${TARGET_COMMAND[@]}")")
        return 0
      fi
      attempt=1
    else
      sleep "$RETRY_SECONDS"
      attempt=$((attempt + 1))
    fi
    make_plan "$step"
  done
}

# 失敗したコマンドです。最後のまとめに表示します。
declare -a FAILED_COMMANDS=()
# 今の対象に行っている cf の引数、対象の表示、動作（delete か revert）、何回目に試しているかです。
declare -a TARGET_COMMAND=()
TARGET_LABEL='' TARGET_ACTION='' TARGET_ATTEMPT=1

# apply_target <手順> <キー>: PLAN_FILE の 1 つの対象に、決めた操作を順に行います。
#   終了コードは、0 が成功、1 が失敗、2 がすでに対象でなくなっていることを表します。
apply_target() {
  local step="$1" key="$2"
  read_fields target "$key"
  next_record || return 2
  TARGET_ACTION="${RECORD[1]}" TARGET_LABEL="${RECORD[2]}"
  # 先に行った操作の影響を受けるものは、実行する直前に調べ直します。
  if [[ "${RECORD[3]}" == fresh && $DRY_RUN -eq 0 ]]; then
    make_plan "$step"
    read_fields target "$key"
    next_record || return 2
  fi
  while next_record; do
    case "${RECORD[0]}" in
      cf)
        TARGET_COMMAND=("${RECORD[@]:1}")
        cf_try_change "${TARGET_COMMAND[@]}" || return 1
        if [[ "${TARGET_COMMAND[*]:0:2}" == 'd1 delete' && $DRY_RUN -eq 0 ]]; then
          RESTORABLE_DATABASES+=("npx -y cf@$CF_VERSION d1 undelete ${TARGET_COMMAND[2]}（${TARGET_LABEL}）")
        fi
        ;;
      empty) empty_bucket "${RECORD[1]}" || return 1 ;;
      index) delete_index "${RECORD[1]}" || return 1 ;;
      vectors) delete_added_vectors "${RECORD[1]}" || return 1 ;;
      *) write_record "${RECORD[@]}" ;;
    esac
  done
}

# write_record <record、forget、unset のどれか> [値]...: inventory.mjs が決めたとおりに、作業の記録を書き直します。
write_record() {
  case "$1" in
    record) record_made "${@:2}" ;;
    forget) forget_made "$2" "$3" ;;
    unset) state_unset "${@:2}" ;;
    *) die "分からない操作です: $1" ;;
  esac
}
# 消したあとに戻せる D1 データベースの、戻すコマンドです。
declare -a RESTORABLE_DATABASES=()

# empty_bucket <バケット>: バケットのファイルを、すべて消します。
#   件数が多くても終えられるように、Cloudflare の中で動くジョブに消してもらい、終わるまで待ちます。
#   説明: https://developers.cloudflare.com/r2/buckets/delete-buckets/
empty_bucket() {
  local bucket="$1" job='' status='' waited=0
  TARGET_COMMAND=(r2 buckets jobs create "$bucket" --job-type prefixDelete --prefix '' --force)
  cf_try_change "${TARGET_COMMAND[@]}" || return 1
  if [[ $DRY_RUN -eq 1 ]]; then return 0; fi
  json_assign "$CF_OUT" job='(d && d.result && d.success !== undefined ? d.result : d)?.id' status='(d && d.result && d.success !== undefined ? d.result : d)?.status'
  if [[ -z "$job" ]]; then
    CF_ERR='ファイルを消すジョブの ID を、応答から読めませんでした。'
    return 1
  fi
  if [[ "$status" != COMPLETED ]]; then note "バケット $bucket のファイルを消しています。件数が多いと、時間がかかります。"; fi
  while true; do
    case "$status" in
      COMPLETED) return 0 ;;
      FAILED | CANCELLED | CANCELED)
        CF_ERR="ファイルを消すジョブが終わりませんでした。ジョブの状態: $status"
        return 1
        ;;
    esac
    if [[ $waited -ge $JOB_WAIT_SECONDS ]]; then
      CF_ERR="${JOB_WAIT_SECONDS} 秒待っても、ファイルを消すジョブが終わりませんでした。ジョブは Cloudflare の中で続いています。しばらくしてから、もう一度実行してください。"
      return 1
    fi
    sleep "$JOB_POLL_SECONDS"
    waited=$((waited + (JOB_POLL_SECONDS > 0 ? JOB_POLL_SECONDS : 1)))
    TARGET_COMMAND=(r2 buckets jobs get "$job" --bucket-name "$bucket")
    cf_read "${TARGET_COMMAND[@]}" || return 1
    status="$(json_query "$CF_OUT" '(d && d.result && d.success !== undefined ? d.result : d)?.status')"
  done
}

# delete_index <インデックス>: インデックスを、中のベクトルごと消します。
#   入っているベクトルの件数が多いという理由で消せないときのために、2 回目も失敗したら、ベクトルを消して空にしてから、もう一度消します。
#   1 回目で空にしないのは、通信の失敗のように、もう一度試すだけで済むことがあるからです。
delete_index() {
  local index="$1" listed="$WORK_TMP/vectors-in-$1.txt" reason
  TARGET_COMMAND=(vectorize delete "$index" --force)
  if cf_try_change "${TARGET_COMMAND[@]}"; then return 0; fi
  if [[ $TARGET_ATTEMPT -eq 1 ]]; then return 1; fi
  reason="$CF_ERR"
  # ベクトルの一覧を読めないか、空のインデックスなら、消せない理由はほかにあります。
  if ! list_vector_ids "$index" "$listed" || [[ ! -s "$listed" ]]; then
    CF_ERR="$reason"
    return 1
  fi
  note "インデックス $index は、ベクトルが入ったままでは消せませんでした。先にベクトルを消します。"
  delete_vectors "$index" listed "$listed" || return 1
  wait_for_vectors "$index"
  TARGET_COMMAND=(vectorize delete "$index" --force)
  cf_try_change "${TARGET_COMMAND[@]}"
}

# delete_added_vectors <インデックス>: はじめからあったインデックスから、setup.sh が足したベクトルだけを消します。
delete_added_vectors() {
  local index="$1" file="$STATE_DIR/added-vectors-$1.json"
  if [[ $DRY_RUN -eq 1 ]]; then
    cf_try_change vectorize vectors bulk-delete --index-name "$index" --ids '<setup.sh が足したベクトルの ID>'
    return 0
  fi
  delete_vectors "$index" recorded "$file" || return 1
  rm -f "$file"
}

# delete_vectors <インデックス> <recorded か listed> <ID のファイル>: ファイルにある ID のベクトルを消します。
#   1 回に指定できる ID の件数に上限があるので、何回かに分けます（steps/20-resources.sh の CLEAR_DELETE_SIZE）。
delete_vectors() {
  local index="$1" source="$2" file="$3" body number=0
  local -a batches=()
  TARGET_COMMAND=(vectorize vectors bulk-delete --index-name "$index" --ids '<消すベクトルの ID>')
  node "$HELPERS_DIR/vectors.mjs" batches "$source" "$file" "$CLEAR_DELETE_SIZE" >"$WORK_TMP/vector-batches.bin" || die "消すベクトルの ID を読めませんでした: $file"
  mapfile -d '' -t batches <"$WORK_TMP/vector-batches.bin"
  for body in "${batches[@]}"; do
    number=$((number + 1))
    # 件数が多いと時間がかかるので、どこまで進んだかを、ときどき表示します。
    if ((number % 20 == 0)); then note "ベクトルを消しています（$number / ${#batches[@]} 回目）"; fi
    cf_try_change vectorize vectors bulk-delete --index-name "$index" --body "$body" || return 1
  done
}

# wait_for_vectors <インデックス>: 消したベクトルが、インデックスからなくなるのを待ちます。
#   ベクトルは、コマンドが終わったあとに、Cloudflare の中で消されます。
#   出典: https://developers.cloudflare.com/vectorize/reference/client-api/#delete-vectors-by-id
#   待つ時間は、setup.sh が登録済みの資料を削除するときと同じ設定で変えられます（steps/20-resources.sh の wait_until_cleared）。
#   一覧を読めないときと、待つ時間の上限を過ぎたときは、待つのをやめます。そのあとでインデックスを消せるかどうかで、結果が決まります。
wait_for_vectors() {
  local index="$1" started=$SECONDS
  while [[ $((SECONDS - started)) -lt ${RAG_CLEAR_WAIT_SECONDS:-600} ]]; do
    cf_read vectorize vectors list --index-name "$index" --result-count 1 || return 0
    if json_true "$CF_OUT" '((d?.result ?? d)?.vectors ?? []).length === 0'; then return 0; fi
    sleep "${RAG_CLEAR_INTERVAL_SECONDS:-5}"
  done
}

destroy_workers() {
  note 'デプロイしたコード、シークレット、定期実行、カスタムドメイン、Durable Objects のデータも、Worker と一緒に消えます。'
  run_targets workers
}
destroy_hostnames() { run_targets hostnames; }
destroy_mtls() {
  run_targets mtls
  note '失効したクライアント証明書は、Cloudflare の一覧に「失効」として残ります。一覧から消す操作はありません。'
}
destroy_waf() { run_targets waf; }
destroy_queues() { run_targets queues; }
destroy_r2() { run_targets r2; }
destroy_d1() { run_targets d1; }
destroy_vectorize() { run_targets vectorize; }
destroy_ai_gateway() { run_targets ai-gateway; }
destroy_turnstile() { run_targets turnstile; }
destroy_email() { run_targets email; }
destroy_spend() { run_targets spend; }

# ------------------------------------------------------------
# zone: setup.sh が追加したゾーンを消す
# ------------------------------------------------------------

destroy_zone() {
  if [[ $DRY_RUN -eq 0 ]]; then make_plan zone; fi
  plan_keys zone delete
  if [[ ${#PLAN_KEYS[@]} -eq 0 ]]; then
    note 'setup.sh が追加したゾーンはありません。'
    return 0
  fi
  if [[ ${#FAILED_ITEMS[@]} -gt 0 ]]; then
    UNDECIDED_ITEMS+=('ゾーンの削除（先に消すものが残っています）')
    note '先に消すものが残っているので、ゾーンはまだ消しません。消せなかったものを片付けてから、もう一度実行してください。'
    return 0
  fi
  local key name
  local -a keys=("${PLAN_KEYS[@]}")
  for key in "${keys[@]}"; do
    name="${key#zone:}"
    if [[ $DRY_RUN -eq 1 ]] || zone_can_be_deleted "$name"; then run_target zone "$key"; fi
  done
}

# zone_can_be_deleted <ゾーンの名前>: ゾーンごと消してよいかを確かめます。
#   ゾーンを消すと、利用者が足した DNS レコードも消えます。残っていれば、消してよいかを聞きます。
zone_can_be_deleted() {
  local name="$1" found id status records count more=''
  if ! cf_read zones list --name "$name"; then
    show_cf_failure zones list --name "$name"
    failed "調べられなかったので、消していません: ゾーン $name"
    return 1
  fi
  found="$(json_query "$CF_OUT" "rows.find(row => row.name === $(js_string "$name"))")"
  # 調べてから消すまでのあいだに、なくなっていることがあります。
  if [[ -z "$found" ]]; then return 0; fi
  json_assign "$found" id=d.id status=d.status
  if ! cf_read dns records list --zone "$id" --per-page 100; then
    show_cf_failure dns records list --zone "$id" --per-page 100
    failed "DNS レコードを調べられなかったので、消していません: ゾーン $name"
    return 1
  fi
  records="$(json_query "$CF_OUT" 'rows.slice(0, 20).map(row => `${row.type} ${row.name}`).join("、")')"
  count="$(json_query "$CF_OUT" 'rows.length')"
  if [[ "$count" -ge 100 ]]; then more='以上'; fi
  if [[ "$count" -gt 0 ]]; then
    note "ゾーン $name に、setup.sh が作っていない DNS レコードが $count 件${more}あります: $records"
    note 'ゾーンを消すと、これらのレコードと、ゾーンに設定したほかの内容も消えます。'
    if [[ $INTERACTIVE -ne 1 ]] || ! ask_yes_no 'ゾーンごと消しますか'; then
      UNDECIDED_ITEMS+=("ゾーン $name（setup.sh が作っていない DNS レコードがあるので、残しています）")
      note 'ゾーンを残します。消してよいときは、端末からもう一度実行して y と答えてください。'
      return 1
    fi
  fi
  if [[ "$status" != active ]]; then return 0; fi

  manual_step nameservers later '' "ドメイン $name のネームサーバーを、Cloudflare から別の会社に切り替える" \
    "ドメインの名前解決を、ゾーンを消したあとも続けられるようにします。
ネームサーバーを Cloudflare に向けたままゾーンを消すと、このドメインのサイトとメールが使えなくなります。" \
    'ネームサーバーは、ドメインを登録した会社（レジストラ）の画面で変えます。Cloudflare の API では変えられません。' \
    "ドメインを登録した会社の管理画面
  説明: https://developers.cloudflare.com/fundamentals/manage-domains/remove-domain/" \
    "1. DNSSEC を有効にしているときは、先に DS レコードを消します。残っていると、切り替えたあとに名前解決が失敗します。
2. ネームサーバーを、これから使う DNS サービスのものに変えます。もとのネームサーバーに戻すときは、控えてある値を入力します。
3. このドメインを使わないときは、ネームサーバーを、ドメインを登録した会社が用意している初期値に戻します。" \
    'スクリプトからは確かめられません。切り替えが済んだら、Enter キーを押してください。ゾーンを消します。'
  [[ "$MANUAL_RESULT" == done ]]
}

# ------------------------------------------------------------
# verify: 消し終えたかを確かめる
# ------------------------------------------------------------

destroy_verify() {
  if [[ $DRY_RUN -eq 1 ]]; then
    note '--dry-run なので、確かめません。'
    return 0
  fi
  check_left_over
  if [[ $LEFT_OVER -eq 0 ]]; then note 'setup.sh が作ったもので、消し残したものはありません。'; fi
}

# 今回の実行で行わなかった手順も含めて、Cloudflare に残っているものを調べます。
#   サインアウトして手元のファイルを消してよいかを決めるために使います。1 回の実行で調べるのは、1 回だけです。
VERIFIED=0
LEFT_OVER=0
check_left_over() {
  local -a lines=()
  local line attempt
  [[ $VERIFIED -eq 0 ]] || return 0
  VERIFIED=1
  for ((attempt = 1; ; attempt++)); do
    make_plan
    plan_keys all delete revert
    # 消したものが一覧からなくなるまでに、時間がかかることがあります。すべて消したはずのときは、待って調べ直します。
    if [[ ${#PLAN_KEYS[@]} -eq 0 || $attempt -ge $RETRY_COUNT || -n "$ONLY_STEP$FROM_STEP" ]] || work_is_left; then break; fi
    sleep "$RETRY_SECONDS"
  done
  if show_problems all; then LEFT_OVER=1; fi
  plan_keys all delete revert ask
  if [[ ${#PLAN_KEYS[@]} -gt 0 ]]; then
    LEFT_OVER=1
    note 'まだ残っているもの'
    mapfile -t lines < <(plan_lines show delete; plan_lines show revert; plan_lines show ask)
    for line in "${lines[@]}"; do note "- $line"; done
  fi
  if [[ $LEFT_OVER -eq 0 ]]; then forget_gone; fi
  # 消せなかったものと決まっていないものは、先の手順で記録してあります。手順を選んで実行したときは、ここで記録します。
  if [[ $LEFT_OVER -eq 1 ]] && ! work_is_left; then UNDECIDED_ITEMS+=('Cloudflare に残っているもの（すべての手順を実行すると消します）'); fi
}

# 記録にあるのに、Cloudflare にはもうないものの記録を消します。
#   Worker と一緒に消えた DNS レコードなどの記録が残っていると、ほかのアカウントの分を消すときに、まだ残っているものとして数えてしまいます。
forget_gone() {
  local index
  read_fields gone
  for ((index = 0; index < ${#FIELDS[@]}; index += 2)); do forget_made "${FIELDS[index]}" "${FIELDS[index + 1]}"; done
}
