#!/usr/bin/env bash
# shellcheck shell=bash
#
# 利用額の通知を設定する手順、公開した URL を確かめる手順、結果をまとめる手順です。
# setup.sh が読み込みます。単体では実行しません。

# ------------------------------------------------------------
# spend: 利用額の通知を設定する
# ------------------------------------------------------------

# 通知を送る金額（USD）の既定値です。RAG_SPEND_ALERT_WORKERS_USD と RAG_SPEND_ALERT_DO_USD で変えられます。
# 通知は、この金額の 80 % と 100 % に達したときに送られます。
DEFAULT_SPEND_ALERT_USD=10

# usd_to_cents <設定の名前>: 設定の金額を、セントの整数にして出力します。
usd_to_cents() {
  local name="$1" value
  value="$(setting "$name")"
  value="${value:-$DEFAULT_SPEND_ALERT_USD}"
  [[ "$value" =~ ^[0-9]+(\.[0-9]{1,2})?$ ]] || die "$name の値を、金額として読めません: $value" '10 や 12.50 のように、USD の金額を書いてください。'
  node -e 'const cents = Math.round(Number(process.argv[1]) * 100); if (!(cents > 0)) process.exit(1); process.stdout.write(String(cents))' "$value" ||
    die "$name は、0 より大きい金額にしてください。"
}

# ensure_spend_alert <製品の ID> <製品の表示名> <セント> <通知先> <今の通知の一覧>
ensure_spend_alert() {
  local product="$1" label="$2" cents="$3" email="$4" policies="$5" name found id version
  name="$PREFIX: $label の利用額の通知"
  found="$(json_query "$policies" "d.find(policy => policy.name === $(js_string "$name"))")"

  if [[ -z "$found" ]]; then
    cf_try_change billing spend-policies create --name "$name" --product-id "$product" --enabled true \
      --threshold-cents "$cents" --action notification --notification-email "$email" || return 1
    changed "$label の利用額の通知（$(cents_text "$cents") USD の 80 % と 100 % で、$email に知らせる）"
    return 0
  fi
  if json_true "$found" "d.action === 'notification' && d.enabled === true && d.threshold_cents === $cents && d.notification_email === $(js_string "$email") && d.product_id === $(js_string "$product")"; then
    kept "$label の利用額の通知（$(cents_text "$cents") USD、$email）"
    return 0
  fi
  json_assign "$found" id=d.id version='d.version ?? ""'
  cf_try_change billing spend-policies update "$id" --if-match "$version" --name "$name" --product-id "$product" --enabled true \
    --threshold-cents "$cents" --action notification --notification-email "$email" || return 1
  changed "$label の利用額の通知（$(cents_text "$cents") USD、$email に変更）"
}

cents_text() {
  node -e 'process.stdout.write((Number(process.argv[1]) / 100).toFixed(2).replace(/\.00$/, ""))' "$1"
}

step_spend() {
  local email workers_cents do_cents policies='[]' failed=0
  email="$(setting RAG_SPEND_ALERT_EMAIL)"
  email="${email:-$(setting RAG_ALERT_EMAIL_TO)}"
  workers_cents="$(usd_to_cents RAG_SPEND_ALERT_WORKERS_USD)"
  do_cents="$(usd_to_cents RAG_SPEND_ALERT_DO_USD)"

  note 'Workers と Durable Objects の利用額が決めた金額に近づいたときに、Cloudflare からメールを受け取れるようにします。'
  note '利用を自動で止める上限（usage_block）は設定しません。上限に達すると、Worker の実行がすべて拒否され、サービスが止まるためです。'

  if [[ -z "$email" && $INTERACTIVE -eq 1 && $DRY_RUN -eq 0 ]]; then
    while true; do
      ask '利用額の通知を受け取るメールアドレス（設定しないときは、何も入力せずに Enter キーを押してください）'
      if [[ -z "$REPLY_TEXT" || "$REPLY_TEXT" =~ ^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$ ]]; then break; fi
      note 'メールアドレスを入力してください。'
    done
    if [[ -n "$REPLY_TEXT" ]]; then
      email="$REPLY_TEXT"
      save_setting RAG_SPEND_ALERT_EMAIL "$email"
    fi
  fi

  if [[ -z "$email" ]]; then
    skipped "利用額の通知（通知先のメールアドレスがありません。設定するときは、$ENV_FILE に RAG_SPEND_ALERT_EMAIL を書いて、spend の手順を実行してください）"
  else
    if can_lookup; then
      if cf_read billing spend-policies list; then policies="$(json_query "$CF_OUT" 'rows')"; else failed=1; fi
    fi
    if [[ $failed -eq 0 ]]; then
      ensure_spend_alert workers 'Workers' "$workers_cents" "$email" "$policies" || failed=1
    fi
    if [[ $failed -eq 0 ]]; then
      ensure_spend_alert durable_objects 'Durable Objects' "$do_cents" "$email" "$policies" || failed=1
    fi
    if [[ $failed -eq 1 ]]; then
      if [[ -n "$CF_ERR" ]]; then indent_text "$CF_ERR" >&2; fi
      manual_step spend-alert later '' 'Workers と Durable Objects の利用額の通知を、ダッシュボードで設定する' \
        'Workers と Durable Objects の利用額が、決めた金額に近づいたことをメールで受け取れるようにします。' \
        'スクリプトは cf billing spend-policies で設定しようとしましたが、Cloudflare が受け付けませんでした（上のエラー）。
この機能（Spend Management）は、公開されて間もない機能です。アカウントの種類や、API トークンの権限（Billing の編集）によっては、cf から使えないことがあります。' \
        'https://dash.cloudflare.com/?to=/:account/billing
  説明: https://developers.cloudflare.com/billing/manage/spend-management/' \
        "1. 上のページで Spend Management を開きます。
2. Workers の行と Durable Objects の行で、通知を受け取る金額とメールアドレス（$email）を設定します。
3. 利用を止める上限（spending limit）は、有効にしません。上限に達すると、Worker の実行がすべて拒否されます。" \
        'スクリプトからは確かめられません。設定を済ませたことを、スクリプトに伝えてください。'
    fi
  fi

  # Workers AI と Vectorize の料金は、上の通知の対象になりません。アカウント全体の利用額の通知（Budget alert）で補います。
  ensure_budget_alert "$email"
}

# アカウント全体の利用額の通知（Budget alert）を送る金額（USD）の既定値です。RAG_BUDGET_ALERT_USD で変えられます。
# 台帳 4 つの 1 か月の予算の合計は 300 USD です（workers/shared/contracts.ts の QUOTA.ledgerMonthlyMicroUsd の 4 倍）。
# 台帳が上限に達する前に気づけるように、その 80 % にしています。
DEFAULT_BUDGET_ALERT_USD=240

# ensure_budget_alert <通知先>
#   アカウント全体の従量課金の合計が決めた金額を超えたときにメールを送る通知を、cf alerting policies で作ります。
#   通知の種類は billing_budget_alert、金額は filters.total_spend_dollars に文字列で 1 つ指定します。
#   出典: https://developers.cloudflare.com/api/resources/alerting/subresources/policies/methods/create/
ensure_budget_alert() {
  local email="$1" dollars name body policies='[]' found id failed=0
  dollars="$(setting RAG_BUDGET_ALERT_USD)"
  dollars="${dollars:-$DEFAULT_BUDGET_ALERT_USD}"
  [[ "$dollars" =~ ^[0-9]+(\.[0-9]{1,2})?$ ]] && node -e 'process.exit(Number(process.argv[1]) > 0 ? 0 : 1)' "$dollars" ||
    die "RAG_BUDGET_ALERT_USD の値を、金額として読めません: $dollars" '240 や 120.50 のように、0 より大きい USD の金額を書いてください。'
  name="$PREFIX: アカウント全体の利用額の通知"

  note 'Workers AI、Vectorize、D1、Queues、R2 を含む、アカウント全体の従量課金の合計が決めた金額を超えたときに、メールを受け取れるようにします。'
  note '通知は知らせるだけで、利用を止めません。'

  if [[ -z "$email" ]]; then
    skipped "アカウント全体の利用額の通知（通知先のメールアドレスがありません。設定するときは、$ENV_FILE に RAG_SPEND_ALERT_EMAIL を書いて、spend の手順を実行してください）"
    return 0
  fi
  if manual_is_done budget-alert; then
    kept 'アカウント全体の利用額の通知（ダッシュボードで作ったと記録されています）'
    return 0
  fi

  body="$(node -e 'const [name, dollars, email] = process.argv.slice(1)
process.stdout.write(JSON.stringify({ name, alert_type: "billing_budget_alert", enabled: true, filters: { total_spend_dollars: [dollars] }, mechanisms: { email: [{ id: email }] } }))' "$name" "$dollars" "$email")"
  if can_lookup; then
    if cf_read alerting policies list; then policies="$(json_query "$CF_OUT" 'rows')"; else failed=1; fi
  fi
  if [[ $failed -eq 0 ]]; then
    found="$(json_query "$policies" "d.find(policy => policy.alert_type === 'billing_budget_alert' && policy.name === $(js_string "$name"))")"
    if [[ -z "$found" ]]; then
      if cf_try_change alerting policies create --body "$body"; then
        changed "アカウント全体の利用額の通知（$dollars USD を超えたら、$email に知らせる）"
      else
        failed=1
      fi
    elif json_true "$found" "d.enabled === true && d.filters?.total_spend_dollars?.length === 1 && Number(d.filters.total_spend_dollars[0]) === Number($(js_string "$dollars")) && (d.mechanisms?.email ?? []).some(item => item.id === $(js_string "$email"))"; then
      kept "アカウント全体の利用額の通知（$dollars USD、$email）"
    else
      id="$(json_query "$found" 'd.id')"
      if cf_try_change alerting policies update "$id" --body "$body"; then
        changed "アカウント全体の利用額の通知（$dollars USD、$email に変更）"
      else
        failed=1
      fi
    fi
  fi
  if [[ $failed -eq 0 ]]; then return 0; fi

  if [[ -n "$CF_ERR" ]]; then indent_text "$CF_ERR" >&2; fi
  manual_step budget-alert later '' 'アカウント全体の利用額の通知（Budget alert）を、ダッシュボードで作る' \
    'Workers AI、Vectorize、D1、Queues、R2 を含む、アカウント全体の従量課金の合計が決めた金額を超えたときに、メールを受け取れるようにします。
Workers AI の費用は、Worker の中の台帳が 1 か月 300 USD（台帳 4 つの合計）までに抑えます。この通知は、台帳が正しく働いているかを外から確かめるために使います。' \
    'スクリプトは cf alerting policies で通知を作ろうとしましたが、Cloudflare が受け付けませんでした（上のエラー）。
アカウントの種類や、API トークンの権限（Notifications の編集）によっては、cf から作れないことがあります。' \
    'https://dash.cloudflare.com/?to=/:account/billing
  説明: https://developers.cloudflare.com/billing/manage/budget-alerts/' \
    "1. 上のページで Billable Usage を開きます。
2. Create budget alert を選びます。
3. 通知を受け取る金額（$dollars USD）を入力して、保存します。" \
    'スクリプトからは確かめられません。設定を済ませたことを、スクリプトに伝えてください。'
}

# ------------------------------------------------------------
# verify: 公開した URL の応答を確かめる
# ------------------------------------------------------------

declare -a VERIFY_FAILURES=()
HTTP_STATUS=''
HTTP_BODY=''

# http_call <メソッド> <URL> [curl の引数]...: 応答の状態コードを HTTP_STATUS、本文を HTTP_BODY に入れます。
#   つながらなかったときは、HTTP_STATUS が 000 になります。
http_call() {
  local method="$1" url="$2" body_file
  shift 2
  body_file="$(mktemp "$WORK_TMP/http.XXXXXX")"
  HTTP_STATUS="$("$CURL_BIN" --silent --show-error --max-time 20 --output "$body_file" --write-out '%{http_code}' --request "$method" "$@" "$url" 2>/dev/null)" || HTTP_STATUS="${HTTP_STATUS:-000}"
  if [[ ! "$HTTP_STATUS" =~ ^[0-9]{3}$ ]]; then HTTP_STATUS=000; fi
  HTTP_BODY="$(head -c 65536 "$body_file")"
  rm -f "$body_file"
}

# expect_status <確かめる内容> <期待する状態コード> <違ったときの説明>
expect_status() {
  if [[ "$HTTP_STATUS" == "$2" ]]; then
    note "確認できました: $1（$HTTP_STATUS）"
  else
    note "確認できません: $1（期待した状態コードは $2、実際は $HTTP_STATUS）"
    VERIFY_FAILURES+=("$1: $3")
  fi
}

# はじめてのデプロイのあとは、証明書ができるまで接続できません。つながるまで待ちます。
wait_for_host() {
  local url="$1" waited=0 limit="${RAG_VERIFY_WAIT_SECONDS:-300}"
  while true; do
    http_call GET "$url"
    if [[ "$HTTP_STATUS" != 000 ]]; then return 0; fi
    if [[ $waited -ge $limit ]]; then return 1; fi
    if [[ $waited -eq 0 ]]; then note "まだ接続できません。DNS と証明書ができるまで、最長で ${limit} 秒待ちます。"; fi
    sleep 15
    waited=$((waited + 15))
  done
}

step_verify() {
  VERIFY_FAILURES=()
  local discovery="https://$AUTH_HOST/.well-known/openid-configuration"

  if [[ $DRY_RUN -eq 1 ]]; then
    note '--dry-run なので、URL には接続しません。実際の実行では、次のことを確かめます。'
    note "  - $discovery が 200 を返し、issuer が $ISSUER である"
    note "  - https://$AUTH_HOST/.well-known/jwks.json の鍵が、API Worker に渡した公開鍵と同じである"
    note "  - 認可サーバーに登録していないパスと、API の /rag のほかのパスが、WAF で 403 になる"
    note "  - トークンのない POST https://$API_HOST/rag が 401 になる"
    if [[ "$MTLS" == on ]]; then
      note "  - 証明書のない接続が、$API_MTLS_HOST で 403 になる"
      note "  - クライアント証明書を使って、$AUTH_MTLS_HOST でトークンを受け取れる"
    fi
    return 0
  fi

  if ! wait_for_host "$discovery"; then
    VERIFY_FAILURES+=("$AUTH_HOST に接続できません: DNS のレコードか証明書が、まだできていない可能性があります。数分待ってから、もう一度確かめてください。")
  else
    # 1. 認可サーバーの設定の公開
    expect_status '認可サーバーが設定を公開している' 200 'Auth Worker がデプロイされているか、ホスト名が Worker に付いているかを確かめてください。'
    if [[ "$HTTP_STATUS" == 200 ]] && ! json_valid "$HTTP_BODY"; then
      VERIFY_FAILURES+=('認可サーバーの設定を JSON として読めません。')
    elif [[ "$HTTP_STATUS" == 200 ]] && ! json_true "$HTTP_BODY" "d.issuer === $(js_string "$ISSUER")"; then
      VERIFY_FAILURES+=("認可サーバーの issuer が $ISSUER ではありません。RAG_ZONE を変えたあとは、deploy の手順を実行してください。")
    fi

    # 2. 公開鍵。API Worker が検証に使う鍵と、認可サーバーが公開している鍵が同じであることを確かめます。
    http_call GET "https://$AUTH_HOST/.well-known/jwks.json"
    expect_status '認可サーバーが公開鍵を公開している' 200 'Auth Worker のログで、event が auth.error の行を確かめてください。'
    if [[ "$HTTP_STATUS" == 200 ]] && json_valid "$HTTP_BODY" && [[ -n "$(setting RAG_AUTH_JWKS)" ]]; then
      local published configured
      published="$(json_query "$HTTP_BODY" '(d.keys ?? []).map(key => key.kid).sort().join(" ")')"
      configured="$(json_query "$RAG_AUTH_JWKS" '(d.keys ?? []).map(key => key.kid).sort().join(" ")')"
      if [[ "$published" == "$configured" ]]; then
        note '確認できました: 認可サーバーの公開鍵と、API Worker に渡した公開鍵が同じである'
      else
        VERIFY_FAILURES+=('認可サーバーの公開鍵と、API Worker に渡した公開鍵が違います。secrets と deploy の手順を、この順に実行してください。')
      fi
    fi

    # 3. WAF のカスタムルール。Worker に届くと 404 が返るので、403 なら WAF が拒否しています。
    http_call GET "https://$AUTH_HOST/not-registered-path"
    expect_status '認可サーバーに登録していないパスを、WAF が拒否する' 403 'waf の手順が済んでいるかを確かめてください。404 のときは、リクエストが Worker まで届いています。'
    http_call GET "https://$API_HOST/"
    expect_status 'API の /rag のほかのパスを、WAF が拒否する' 403 'waf の手順が済んでいるかを確かめてください。404 のときは、リクエストが Worker まで届いています。'

    # 4. API。トークンがなければ、API Worker が 401 を返します。
    http_call POST "https://$API_HOST/rag" --header 'Content-Type: application/json' --data '{"query":"test"}'
    expect_status 'トークンのない質問を、API が 401 で拒否する' 401 'API Worker がデプロイされているかを確かめてください。403 のときは、WAF のルールが POST /rag も拒否しています。'

    if [[ "$MTLS" == on ]]; then verify_mtls; fi
  fi

  if [[ ${#VERIFY_FAILURES[@]} -eq 0 ]]; then
    changed '公開した URL の確認（すべて期待どおりです）'
    note '回答までの流れは、Monitor Worker が 15 分ごとに試験します。結果は、監査用の D1 の monitor_probes に残ります。'
    return 0
  fi

  local failure
  say ''
  say '期待どおりでなかった確認'
  for failure in "${VERIFY_FAILURES[@]}"; do note "- $failure"; done
  note 'WAF のルールとホスト名は、反映されるまでに数分かかることがあります。少し待ってから、次のコマンドでもう一度確かめてください。'
  note "  $SETUP_COMMAND --step verify"
  MANUAL_ITEMS+=('verify|公開した URL の応答を、もう一度確かめる')
}

verify_mtls() {
  local key="$STATE_DIR/admin-client.key" certificate="$STATE_DIR/admin-client.pem" admin_id
  admin_id="${RAG_ADMIN_CLIENT_ID:-$PREFIX-admin}"

  http_call POST "https://$API_MTLS_HOST/rag" --header 'Content-Type: application/json' --data '{"query":"test"}'
  expect_status "証明書のない接続を、$API_MTLS_HOST で WAF が拒否する" 403 'mtls と waf の手順が済んでいるかを確かめてください。'

  if [[ ! -f "$key" || ! -f "$certificate" ]]; then
    note "クライアント証明書が $STATE_DIR にないので、証明書を使う確認は行いません。"
    return 0
  fi
  # 管理用のサーバーと同じ方法で、トークンを受け取れることを確かめます。トークンは使わずに捨てます。
  http_call POST "https://$AUTH_MTLS_HOST/token" --cert "$certificate" --key "$key" \
    --data-urlencode 'grant_type=client_credentials' --data-urlencode "client_id=$admin_id" \
    --data-urlencode 'scope=rag:query' --data-urlencode "audience=$API_AUDIENCE"
  expect_status "クライアント証明書を使って、$AUTH_MTLS_HOST でトークンを受け取れる" 200 \
    'mtls の手順が済んでいるかを確かめてください。403 のときは、ホスト名の mTLS がまだ有効になっていないか、証明書が失効しています。401 のときは、クライアントの登録が証明書と合っていません。'
  HTTP_BODY=''
}

# ------------------------------------------------------------
# summary: 結果をまとめる
# ------------------------------------------------------------

# print_items <見出し> <項目>...: 項目があるときだけ、見出しと一覧を表示します。
print_items() {
  local title="$1" item
  shift
  [[ $# -gt 0 ]] || return 0
  say ''
  say "$title"
  for item in "$@"; do note "- $item"; done
}

step_summary() {
  local item auth_db audit_db audit_queue dlq control_queue
  say '============================================================'
  if [[ $DRY_RUN -eq 1 ]]; then say 'まとめ（--dry-run。何も変えていません）'; else say 'まとめ'; fi
  say '============================================================'

  if [[ $DRY_RUN -eq 1 ]]; then
    print_items '行う予定のこと' "${CHANGED_ITEMS[@]}"
  else
    print_items '今回の実行で作ったもの、変えたもの' "${CHANGED_ITEMS[@]}"
  fi
  if [[ ${#KEPT_ITEMS[@]} -gt 0 ]]; then
    say ''
    say "すでにあって、変えなかったもの: ${#KEPT_ITEMS[@]} 件"
  fi
  print_items '行わなかったこと' "${SKIPPED_ITEMS[@]}"
  print_items '運用を始める前に見てほしいこと' "${ATTENTION_ITEMS[@]}"

  # ID は、運用のコマンド（cf d1 query、cf queues messages push）で使います。名前ではなく ID で指定するためです。
  auth_db="$(known_id d1.auth lookup_d1_id "$AUTH_DB")"
  audit_db="$(known_id d1.audit lookup_d1_id "$AUDIT_DB")"
  audit_queue="$(known_id queue.audit lookup_queue_id "$AUDIT_QUEUE")"
  dlq="$(known_id queue.auditDlq lookup_queue_id "$AUDIT_DLQ")"
  control_queue="$(known_id queue.control lookup_queue_id "$CONTROL_QUEUE")"

  say ''
  say '構成'
  note "認可サーバー: $ISSUER"
  note "API: $API_AUDIENCE/rag"
  if [[ "$MTLS" == on ]]; then note "クライアント証明書を使う接続: https://$AUTH_MTLS_HOST、https://$API_MTLS_HOST/rag"; fi
  note "Worker: $STATE_WORKER、$AUDIT_WORKER、$AUTH_WORKER、$API_WORKER、$MONITOR_WORKER"
  note "認可サーバーの D1（$AUTH_DB）の ID: ${auth_db:-まだ分かりません}"
  note "監査用の D1（$AUDIT_DB）の ID: ${audit_db:-まだ分かりません}"
  note "監査記録の Queue（$AUDIT_QUEUE）の ID: ${audit_queue:-まだ分かりません}"
  note "保存できなかった記録の Queue（$AUDIT_DLQ）の ID: ${dlq:-まだ分かりません}"
  note "運用の指示の Queue（$CONTROL_QUEUE）の ID: ${control_queue:-まだ分かりません}"

  say ''
  say '手元に作られたファイル（Git には入りません）'
  note "設定: $ENV_FILE"
  note "シークレットの保管ファイル: $SECRETS_FILE"
  note "作業の記録: $STATE_FILE"
  if [[ "$MTLS" == on ]]; then note "管理用のサーバーのクライアント証明書と秘密鍵: $STATE_DIR/admin-client.pem、$STATE_DIR/admin-client.key"; fi
  if [[ "$APP_SENDER" == mtls ]]; then note "アプリのサーバーのクライアント証明書と秘密鍵: $STATE_DIR/app-client.pem、$STATE_DIR/app-client.key"; fi
  note 'シークレットの保管ファイルと秘密鍵は、パスワード管理ツールなどの安全な場所に控えてください。'
  note 'なくすと、署名鍵と仮名の鍵を作り直すことになります。発行済みのトークンが使えなくなり、監査記録の利用者の仮名も変わります。'

  if [[ ${#MANUAL_ITEMS[@]} -gt 0 ]]; then
    say ''
    say '残っている作業'
    for item in "${MANUAL_ITEMS[@]}"; do note "- ${item#*|}（${item%%|*}）"; done
    note '上の案内の操作を済ませてから、もう一度実行してください。済んでいる手順は、変更されません。'
    note "  $SETUP_COMMAND"
    note 'スクリプトから確かめられない手作業は、--done <かっこの中の ID> を付けて、済ませたことを伝えます。'
  elif [[ $DRY_RUN -eq 0 ]]; then
    say ''
    say '構築は済みました。'
  fi

  say ''
  say '次に読む資料'
  note '運用の操作（通知の調べ方、受付の停止、鍵の更新）: docs/本番構成/03_運用の操作.md'
  note "受付を止めるコマンドの使い方: bash $(quote_args "$SCRIPT_DIR/control.sh") --help"
}
