#!/usr/bin/env bash
# shellcheck shell=bash
#
# 準備の手順です。必要なコマンド、設定、サインイン、プラン、ゾーンを確かめます。
# setup.sh が読み込みます。単体では実行しません。

# 本番にデプロイする Worker です。この順にデプロイします。
PRODUCTION_WORKERS=(state audit auth api monitor)

# ------------------------------------------------------------
# prereq: 必要なコマンドを確かめる
# ------------------------------------------------------------

step_prereq() {
  note "bash ${BASH_VERSION}"

  command -v node >/dev/null 2>&1 || die 'Node.js が見つかりません。' \
    'Node.js 22.18 以上を入れてから、もう一度実行してください。入手先: https://nodejs.org/'
  if ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 18) ? 0 : 1)'; then
    die "Node.js のバージョンが古いです: $(node -p process.versions.node)" \
      'Node.js 22.18 以上が必要です。このスクリプトは、TypeScript のファイルを Node.js でそのまま読み込みます。'
  fi
  note "Node.js $(node -p process.versions.node)"

  command -v openssl >/dev/null 2>&1 || die 'openssl が見つかりません。' \
    'クライアント証明書の鍵と、証明書の署名要求を作るために使います。openssl を入れてから、もう一度実行してください。'
  note "$(openssl version)"

  command -v "$CURL_BIN" >/dev/null 2>&1 || die 'curl が見つかりません。' \
    'デプロイしたあとに、認可サーバーと API の応答を確かめるために使います。curl を入れてから、もう一度実行してください。'

  local worker need_install=0
  cf_available || need_install=1
  for worker in "${PRODUCTION_WORKERS[@]}"; do
    [[ -d "$WORKERS_DIR/$worker/node_modules" ]] || need_install=1
  done
  if [[ $need_install -eq 1 ]]; then
    # pnpm は、package.json の packageManager に書いてあるバージョンを使います。
    local pnpm
    pnpm="$(node -p 'require(process.argv[1]).packageManager ?? ""' "$REPO_ROOT/package.json")"
    [[ "$pnpm" == pnpm@* ]] || die "package.json の packageManager から、pnpm のバージョンを読めませんでした: $REPO_ROOT/package.json"
    if [[ $DRY_RUN -eq 1 ]]; then
      note "--dry-run なので実行しません: (cd $(quote_args "$REPO_ROOT") && npx -y $pnpm install --frozen-lockfile)"
    else
      note "Worker の依存パッケージが入っていないので、${pnpm} で入れます。"
      (cd "$REPO_ROOT" && npx -y "$pnpm" install --frozen-lockfile) || die '依存パッケージを入れられませんでした。' \
        "次のコマンドを手で実行して、エラーを確かめてください: (cd $(quote_args "$REPO_ROOT") && npx -y $pnpm install --frozen-lockfile)"
      changed "依存パッケージ（${pnpm} install）"
    fi
  fi

  if cf_available; then
    local version
    version="$("$CF_BIN" --version </dev/null 2>/dev/null)" || die "cf を実行できませんでした: $CF_BIN"
    note "cf $version"
  elif [[ $DRY_RUN -eq 1 ]]; then
    note 'cf がまだ入っていません。サインインの確認と、Cloudflare への問い合わせは行わずに進みます。'
  else
    die "cf が見つかりません: $CF_BIN" '依存パッケージを入れると、Worker のパッケージの中に cf が入ります。'
  fi
}

# ------------------------------------------------------------
# settings: 設定を確かめる
# ------------------------------------------------------------

valid_zone() {
  [[ "$1" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$ ]]
}

step_settings() {
  if [[ -f "$ENV_FILE" ]]; then note "設定ファイル: $ENV_FILE"; else note "設定ファイルはまだありません: $ENV_FILE"; fi

  if [[ -z "$(setting RAG_ZONE)" ]]; then
    if [[ $INTERACTIVE -eq 1 ]]; then
      note '認可サーバーと API を公開するドメインを決めます。'
      note 'example.com と答えると、auth.example.com と api.example.com で公開します。'
      while true; do
        ask '本番で使うドメイン（Cloudflare に登録するゾーンの名前）'
        REPLY_TEXT="${REPLY_TEXT,,}"
        if valid_zone "$REPLY_TEXT"; then break; fi
        note 'example.com のように、ドメインの名前だけを入力してください。https:// や / は付けません。'
      done
      save_setting RAG_ZONE "$REPLY_TEXT"
    elif [[ $DRY_RUN -eq 1 ]]; then
      RAG_ZONE='example.com'
      export RAG_ZONE
      attention 'RAG_ZONE が設定されていないので、仮のドメイン example.com で表示します。実際に構築するときは、RAG_ZONE を設定してください。'
    else
      stop_for_setting RAG_ZONE '本番で使うドメイン。Cloudflare に登録するゾーンの名前' 'example.com'
    fi
  fi
  valid_zone "$RAG_ZONE" || die "RAG_ZONE の値を、ドメインの名前として読めません: $RAG_ZONE" \
    'example.com のように、小文字のドメインの名前だけを書いてください。'

  local prefix="${RAG_STACK_PREFIX:-rag}"
  [[ "$prefix" =~ ^[a-z][a-z0-9-]{0,19}$ ]] || die "RAG_STACK_PREFIX の値を使えません: $prefix" \
    '小文字の英字で始め、小文字の英字、数字、ハイフンだけを使って、20 文字までにしてください。Worker とリソースの名前の先頭に付きます。'

  if [[ -z "$(setting RAG_MTLS)" && $INTERACTIVE -eq 1 ]]; then
    note '管理用のサーバーから、クライアント証明書を使って接続できるようにするかどうかを決めます（mTLS）。'
    note '使うときは、auth-mtls と api-mtls のホスト名、クライアント証明書、管理用のクライアントを作ります。'
    ask 'クライアント証明書を使う接続を用意しますか (y/n)' 'y'
    if [[ "$REPLY_TEXT" == n || "$REPLY_TEXT" == N ]]; then save_setting RAG_MTLS off; else save_setting RAG_MTLS on; fi
  fi
  case "$(setting RAG_MTLS)" in
    '' | on | off) ;;
    *) attention "RAG_MTLS の値が on でも off でもありません（$(setting RAG_MTLS)）。off 以外は、on として扱われます。" ;;
  esac

  load_stack

  note "ゾーン: $ZONE"
  note "名前の先頭に付ける文字: $PREFIX"
  note "認可サーバー: $ISSUER"
  note "API: $API_AUDIENCE"
  if [[ "$MTLS" == on ]]; then
    note "クライアント証明書を使う接続（mTLS）: 用意します（$AUTH_MTLS_HOST、$API_MTLS_HOST）"
  else
    note 'クライアント証明書を使う接続（mTLS）: 用意しません（RAG_MTLS=off）'
  fi
  note "Worker: $STATE_WORKER、$AUDIT_WORKER、$AUTH_WORKER、$API_WORKER、$MONITOR_WORKER"

  if [[ -n "$(setting RAG_ALERT_EMAIL_TO)" && -z "$(setting RAG_ALERT_EMAIL_FROM)" ]] || [[ -z "$(setting RAG_ALERT_EMAIL_TO)" && -n "$(setting RAG_ALERT_EMAIL_FROM)" ]]; then
    attention 'RAG_ALERT_EMAIL_TO と RAG_ALERT_EMAIL_FROM は、片方だけでは使われません。メールで通知を受け取るときは、両方を設定してください。'
  fi
}

# ------------------------------------------------------------
# signin: Cloudflare にサインインしているかを確かめる
# ------------------------------------------------------------

# サインインの案内に書く、API トークンの権限です。
# 権限の名前は、公式の資料で確かめられていません。そのため、案内の中で確かめ方も伝えます。
API_TOKEN_PERMISSIONS='アカウントの権限: Workers Scripts（編集）、D1（編集）、Queues（編集）、Workers R2 Storage（編集）、
  Vectorize（編集）、Workers AI（読み取り）、AI Gateway（編集）、Turnstile（編集）、
  Billing（編集。利用額の通知を作るために使います）
ゾーンの権限: Zone WAF（編集）、SSL and Certificates（編集）、DNS（編集）'

signin_guide() {
  manual_guide 'Cloudflare にサインインする' \
    'このスクリプトは、cf コマンドで Cloudflare のリソースを作ります。
そのために、cf があなたのアカウントを操作できるようにします。' \
    'サインインには、本人がブラウザーで許可するか、本人が API トークンを発行する必要があります。
スクリプトが代わりに行うことはできません。' \
    '方法 1 では、cf がブラウザーでログインのページを開きます。
方法 2 で API トークンを作るページ: https://dash.cloudflare.com/profile/api-tokens' \
    "方法 1（手元のパソコンで実行するとき）
  1. 次のコマンドを実行します。
       $(quote_args "$CF_BIN") auth login
  2. ブラウザーが開いたら Cloudflare にログインし、cf からのアクセスを許可します。

方法 2（ブラウザーを開けない環境や、CI で実行するとき）
  1. 上のページを開き、Create Token を選んで、カスタムのトークンを作ります。
  2. 次の権限を付けます。
     ${API_TOKEN_PERMISSIONS//$'\n'/$'\n'     }
     権限の名前は、ダッシュボードの表示と違うことがあります。
     権限が足りないと、その手順のコマンドが権限のエラーで止まります。エラーに出た権限を足してください。
  3. 発行されたトークンを、環境変数 CLOUDFLARE_API_TOKEN に入れます。
     トークンは production.env に書きません。次のように入力すると、シェルの履歴にも残りません。
       read -rs CLOUDFLARE_API_TOKEN && export CLOUDFLARE_API_TOKEN" \
    'サインインすると、スクリプトが cf auth whoami で確かめます。'
}

step_signin() {
  if ! cf_available; then
    CF_SIGNED_IN=0
    return 0
  fi

  if cf_signed_in; then
    CF_SIGNED_IN=1
  elif [[ $DRY_RUN -eq 1 ]]; then
    CF_SIGNED_IN=0
    note 'Cloudflare にサインインしていません。'
    note '--dry-run なので、今の状態を問い合わせずに、作るものをすべて表示します。'
    return 0
  else
    signin_guide
    if [[ $INTERACTIVE -eq 1 ]]; then
      if confirm '今ここで cf auth login を実行しますか'; then
        # ブラウザーでの許可を待つので、端末につないだまま実行します。
        (cd "$REPO_ROOT" && "$CF_BIN" auth login) || note 'cf auth login が失敗しました。'
      fi
      while ! cf_signed_in; do
        ask 'サインインが済んだら Enter キーを押してください。やめるときは s と入力して Enter キーを押してください'
        if [[ "$REPLY_TEXT" == s || "$REPLY_TEXT" == S ]]; then break; fi
      done
    fi
    if cf_signed_in; then
      CF_SIGNED_IN=1
    else
      MANUAL_ITEMS+=('signin|Cloudflare にサインインする')
      stop_for_manual signin 'Cloudflare にサインインする' cf_signed_in
    fi
  fi
  note 'Cloudflare にサインインしています。'

  choose_account
}

# 操作するアカウントを決めます。決めたアカウントの ID は、production.env に書きます。
choose_account() {
  local accounts count
  accounts="$(json_query "$WHOAMI_JSON" 'Array.isArray(d.accounts) ? d.accounts : []')"
  if [[ "$accounts" == '[]' || -z "$accounts" ]]; then
    if cf_read accounts list; then accounts="$(json_query "$CF_OUT" 'rows')"; else accounts='[]'; fi
  fi
  count="$(json_query "$accounts" 'd.length')"

  if [[ -n "$(setting CLOUDFLARE_ACCOUNT_ID)" ]]; then
    if [[ "$count" != 0 ]] && ! json_true "$accounts" "d.some(account => account.id === $(js_string "$CLOUDFLARE_ACCOUNT_ID"))"; then
      attention 'CLOUDFLARE_ACCOUNT_ID のアカウントが、サインインしている利用者のアカウントの一覧にありません。ID を確かめてください。'
    fi
    note "アカウント: $CLOUDFLARE_ACCOUNT_ID"
    export CLOUDFLARE_ACCOUNT_ID
    return 0
  fi

  if [[ "$count" == 1 ]]; then
    save_setting CLOUDFLARE_ACCOUNT_ID "$(json_query "$accounts" 'd[0].id')"
    note "アカウント: $(json_query "$accounts" 'd[0].name')（$CLOUDFLARE_ACCOUNT_ID）"
    return 0
  fi

  if [[ "$count" == 0 ]]; then
    stop_for_setting CLOUDFLARE_ACCOUNT_ID '操作する Cloudflare のアカウントの ID。ダッシュボードのアカウントのホームで確かめられます' 'アカウントの ID'
  fi

  note '使えるアカウントが複数あります。'
  json_query "$accounts" 'd.map((account, index) => `  ${index + 1}. ${account.name}（${account.id}）`).join("\n")'
  printf '\n'
  if [[ $INTERACTIVE -eq 1 ]]; then
    while true; do
      ask '操作するアカウントの番号'
      if [[ "$REPLY_TEXT" =~ ^[0-9]+$ ]] && [[ "$REPLY_TEXT" -ge 1 && "$REPLY_TEXT" -le "$count" ]]; then break; fi
    done
    save_setting CLOUDFLARE_ACCOUNT_ID "$(json_query "$accounts" "d[$((REPLY_TEXT - 1))].id")"
    return 0
  fi
  if [[ $DRY_RUN -eq 1 ]]; then
    CF_SIGNED_IN=0
    attention 'アカウントが決まっていないので、今の状態を問い合わせずに表示します。CLOUDFLARE_ACCOUNT_ID を設定すると、今の状態と比べられます。'
    return 0
  fi
  stop_for_setting CLOUDFLARE_ACCOUNT_ID '操作する Cloudflare のアカウントの ID。上の一覧のかっこの中の値' 'アカウントの ID'
}

# ------------------------------------------------------------
# plan: Workers Paid を契約しているかを確かめる
# ------------------------------------------------------------

# 契約の一覧に Workers Paid があるかどうかを調べます。API の応答の形は確かめられていないので、名前で探します。
plan_is_paid() {
  cf_read accounts subscriptions get || return 1
  json_true "$CF_OUT" 'rows.some(row => /workers[ _-]?paid/i.test(JSON.stringify(row)))'
}

step_plan() {
  if manual_is_done workers-paid; then
    kept 'Workers Paid（契約済みと記録されています）'
    return 0
  fi
  if can_lookup && plan_is_paid; then
    kept 'Workers Paid（契約を確かめました）'
    return 0
  fi
  manual_step workers-paid blocking '' 'Workers Paid を契約する' \
    'この構成の Worker は、Workers の有料プラン（Workers Paid）で動かします。
無料プランでは、1 回のリクエストで使える CPU 時間が 10 ミリ秒までです。
この構成の Worker は、パスワードの照合のように、それより長い CPU 時間を使う処理を行います。
そのため、CPU 時間の上限を、認可サーバーは 1,000 ミリ秒、API は 2,000 ミリ秒に設定しています。
料金は、アカウントごとに月 5 USD からです。
  上限の出典: https://developers.cloudflare.com/workers/platform/limits/
  料金の出典: https://developers.cloudflare.com/workers/platform/pricing/' \
    'プランを購入するには、支払い方法を登録し、本人が購入を確定する必要があります。
スクリプトが代わりに行うことはできません。' \
    'https://dash.cloudflare.com/?to=/:account/workers-and-pages' \
    '1. 上のページを開きます。
2. プランを変更する項目を開き、Workers Paid を選びます。
3. 支払い方法を登録し、購入を確定します。
画面の項目の名前は、変わることがあります。見つからないときは、料金の出典のページを見てください。' \
    'スクリプトは cf accounts subscriptions get で契約を調べましたが、Workers Paid を見つけられませんでした。
契約済みのときも、この案内が出ることがあります。そのときは、契約済みであることをスクリプトに伝えてください。'
}

# ------------------------------------------------------------
# zone: ゾーンが有効かを確かめる
# ------------------------------------------------------------

ZONE_STATUS=''       # active、pending など。ゾーンがなければ空です
ZONE_NAMESERVERS=''  # Cloudflare が割り当てたネームサーバーです
ZONE_PLAN=''         # ゾーンのプランの名前です

# ゾーンの今の状態を調べます。有効（active）なら 0 を返します。
zone_is_active() {
  cf_read zones list --name "$ZONE" || return 1
  local found
  found="$(json_query "$CF_OUT" "rows.find(row => row.name === $(js_string "$ZONE"))")"
  if [[ -z "$found" ]]; then
    ZONE_ID=''
    ZONE_STATUS=''
    return 1
  fi
  json_assign "$found" ZONE_ID=d.id ZONE_STATUS=d.status \
    ZONE_NAMESERVERS='(d.name_servers ?? []).map(name => `     ${name}`).join("\n")' \
    ZONE_PLAN='d.plan?.name ?? ""' ZONE_ACCOUNT='d.account?.id ?? ""'
  [[ "$ZONE_STATUS" == active ]]
}

step_zone() {
  if ! can_lookup; then
    note "サインインしていないので、ゾーン $ZONE の状態は確かめません。"
    return 0
  fi

  if zone_is_active; then
    kept "ゾーン $ZONE（有効です。プラン: ${ZONE_PLAN:-不明}）"
    zone_notes
    return 0
  fi

  local purpose="認可サーバー（$AUTH_HOST）と API（$API_HOST）を公開するドメインを、Cloudflare で管理します。
Worker に付けるホスト名、WAF のルール、クライアント証明書は、Cloudflare で有効になったゾーンにだけ設定できます。"
  local reason='ドメインのネームサーバーを Cloudflare に切り替える操作は、ドメインを買った会社（レジストラ）の管理画面で行います。
スクリプトは、その画面を操作できません。'
  local verification='スクリプトが cf zones list で、ゾーンの状態が active になったことを確かめます。
ネームサーバーの切り替えが反映されるまでは、active になりません。'

  if [[ -z "$ZONE_STATUS" ]]; then
    # ゾーンがまだありません。追加はスクリプトでも行えるので、行ってよいかを確かめます。
    note "ゾーン $ZONE は、まだ Cloudflare に登録されていません。"
    if [[ $DRY_RUN -eq 0 ]] && confirm "ゾーン $ZONE を、このスクリプトで Cloudflare に追加しますか"; then
      cf_change zones create --name "$ZONE" --account-id "$CLOUDFLARE_ACCOUNT_ID" --type full
      changed "ゾーン $ZONE（Cloudflare に追加）"
      zone_is_active || true
    fi
  fi

  if [[ -z "$ZONE_STATUS" ]]; then
    manual_step zone blocking zone_is_active "ゾーン $ZONE を Cloudflare に追加し、ネームサーバーを切り替える" \
      "$purpose" "$reason" \
      'Cloudflare のダッシュボード: https://dash.cloudflare.com/
レジストラの管理画面（ドメインを買った会社のサイト）' \
      "1. ダッシュボードのアカウントのホームで、ドメインを追加する操作を選び、$ZONE を入力します。
   次のコマンドでも追加できます。
     $(quote_args "$CF_BIN") zones create --name $ZONE --account-id ${CLOUDFLARE_ACCOUNT_ID:-アカウントの ID} --type full
2. プランは Free を選びます。このスクリプトは、Free プランで作れる数の WAF のルールだけを作ります。
3. Cloudflare が表示した 2 つのネームサーバーを、レジストラの管理画面で $ZONE に設定します。" \
      "$verification"
  else
    manual_step zone blocking zone_is_active "ゾーン $ZONE のネームサーバーを Cloudflare に切り替える" \
      "$purpose" "$reason" \
      "レジストラの管理画面（ドメインを買った会社のサイト）
ゾーンの状態を見るページ: https://dash.cloudflare.com/?to=/:account/:zone/" \
      "1. レジストラの管理画面で、$ZONE のネームサーバーを次の値に書き換えます。
${ZONE_NAMESERVERS:-     （ネームサーバーの名前を取得できませんでした。上のページで確かめてください）}
2. 書き換えたら、反映されるまで待ちます。今の状態は ${ZONE_STATUS} です。" \
      "$verification"
  fi
  if [[ "$MANUAL_RESULT" == done ]]; then zone_notes; fi
}

# ゾーンが決まったあとに、アカウントとプランの注意を出します。
zone_notes() {
  if [[ -n "${ZONE_ACCOUNT:-}" && -n "$(setting CLOUDFLARE_ACCOUNT_ID)" && "$ZONE_ACCOUNT" != "$CLOUDFLARE_ACCOUNT_ID" ]]; then
    attention "ゾーン $ZONE は、CLOUDFLARE_ACCOUNT_ID とは別のアカウントにあります。Worker とゾーンは、同じアカウントに置いてください。"
  fi
  state_set zone.id "$ZONE_ID"
}
