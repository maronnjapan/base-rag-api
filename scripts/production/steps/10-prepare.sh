#!/usr/bin/env bash
# shellcheck shell=bash
#
# 準備の手順です。必要なコマンド、設定、サインイン、ゾーンを確かめます。
# setup.sh と destroy.sh が読み込みます。単体では実行しません。

# 本番にデプロイする Worker です。この順にデプロイします。
PRODUCTION_WORKERS=(state audit auth api monitor)

# ------------------------------------------------------------
# prereq: 必要なコマンドを確かめる
# ------------------------------------------------------------

step_prereq() {
  note "bash ${BASH_VERSION}"

  # Node.js、openssl、curl は、設定ファイルを読む前に ensure_tools で確かめてあります。
  note "Node.js $(node -p process.versions.node)"
  note "$(openssl version)"
  install_dependencies
  show_cf_version
}

# 作業の記録を書いてよいかどうかを返します。
#   destroy.sh では、作業の記録がまだないときは書きません。何も作っていないフォルダーに、記録を残さないようにするためです。
keeps_record() { [[ $SAVE_SETTINGS -eq 1 || -f "$STATE_FILE" ]]; }

# 依存パッケージが入っていないか古いときに、入れます。
INSTALLED_DEPENDENCIES=0
install_dependencies() {
  local worker need_install=0
  cf_available || need_install=1
  # pnpm は、入れたときの pnpm-lock.yaml の写しを node_modules に残します。リポジトリを更新して内容が変わったら、入れ直します。
  cmp -s "$REPO_ROOT/pnpm-lock.yaml" "$REPO_ROOT/node_modules/.pnpm/lock.yaml" || need_install=1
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
      note "依存パッケージが入っていないか、古いので、${pnpm} で入れます。"
      # 1 つも入っていない状態から入れるときだけ、スクリプトが入れたものとして記録します。
      if [[ ! -d "$REPO_ROOT/node_modules" ]] && ! compgen -G "$WORKERS_DIR/*/node_modules" >/dev/null; then
        INSTALLED_DEPENDENCIES=1
        if keeps_record; then record_made created deps node_modules; fi
      fi
      until (cd "$REPO_ROOT" && npx -y "$pnpm" install --frozen-lockfile); do
        problem '依存パッケージを入れられませんでした。上のエラーを確かめてください。'
        ask_retry || exit 1
      done
      changed "依存パッケージ（${pnpm} install）"
    fi
  fi
}

CF_VERSION=''
show_cf_version() {
  if cf_available; then
    CF_VERSION="$("$CF_BIN" --version </dev/null 2>/dev/null)" || die "cf を実行できませんでした: $CF_BIN"
    note "cf $CF_VERSION"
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

# 名前の先頭に付ける文字を確かめます。
check_prefix() {
  local prefix="${RAG_STACK_PREFIX:-rag}"
  [[ "$prefix" =~ ^[a-z][a-z0-9-]{0,19}$ ]] || die "RAG_STACK_PREFIX の値を使えません: $prefix" \
    '小文字の英字で始め、小文字の英字、数字、ハイフンだけを使って、20 文字までにしてください。Worker とリソースの名前の先頭に付きます。'
}

step_settings() {
  if [[ -f "$ENV_FILE" ]]; then note "設定ファイル: $ENV_FILE"; else note "設定ファイルはまだありません: $ENV_FILE"; fi

  if [[ -z "$(setting RAG_ZONE)" ]]; then
    if [[ $INTERACTIVE -eq 1 ]]; then
      note '認可サーバーと API を公開するドメインを決めます。'
      note 'example.com と答えると、auth.example.com と rag-api.example.com で公開します。'
      note 'この構成のためだけに使うドメインをすすめます。WAF のルールは、Free プランでは置ける数が少なく、同じドメインのほかのサイトにも影響するためです。'
      note 'ドメインをまだ持っていないときは、次のページで買えます。'
      note 'Cloudflare で買ったドメインは、はじめから Cloudflare のネームサーバーを使うので、ネームサーバーを切り替える操作が要りません。'
      note '  https://dash.cloudflare.com/?to=/:account/registrar/register'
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

  check_prefix

  if [[ -z "$(setting RAG_MTLS)" && $INTERACTIVE -eq 1 ]]; then
    note 'サーバーから、クライアント証明書を使って接続できるようにするかどうかを決めます（mTLS）。'
    note '使うときは、auth-mtls と rag-api-mtls のホスト名、クライアント証明書、管理用のクライアントを作ります。'
    note '利用者がログインするアプリのサーバーも、RAG_APP_SENDER を mtls にすると、クライアント証明書を使えます。'
    ask 'クライアント証明書を使う接続を用意しますか (y/n)' 'y'
    if [[ "$REPLY_TEXT" == n || "$REPLY_TEXT" == N ]]; then save_setting RAG_MTLS off; else save_setting RAG_MTLS on; fi
  fi
  case "$(setting RAG_MTLS)" in
    '' | on | off) ;;
    *) attention "RAG_MTLS の値が on でも off でもありません（$(setting RAG_MTLS)）。off 以外は、on として扱われます。" ;;
  esac

  load_stack

  case "$APP_SENDER" in
    dpop) ;;
    mtls)
      [[ "$MTLS" == on ]] || die 'RAG_APP_SENDER が mtls ですが、クライアント証明書を使う接続を用意しない設定です（RAG_MTLS=off）。' \
        'RAG_MTLS を on にするか、RAG_APP_SENDER を dpop にしてください。'
      ;;
    *) die "RAG_APP_SENDER の値を使えません: $APP_SENDER" 'dpop か mtls を書いてください。' ;;
  esac

  note "ゾーン: $ZONE"
  note "名前の先頭に付ける文字: $PREFIX"
  note "認可サーバー: $ISSUER"
  note "API: $API_AUDIENCE"
  if [[ "$MTLS" == on ]]; then
    note "クライアント証明書を使う接続（mTLS）: 用意します（$AUTH_MTLS_HOST、$API_MTLS_HOST）"
  else
    note 'クライアント証明書を使う接続（mTLS）: 用意しません（RAG_MTLS=off）'
  fi
  if [[ "$APP_SENDER" == mtls ]]; then
    note 'アプリのトークンを結び付ける相手: アプリのサーバーが持つクライアント証明書（RAG_APP_SENDER=mtls）'
  else
    note 'アプリのトークンを結び付ける相手: アプリが持つ DPoP の鍵（RAG_APP_SENDER=dpop）'
  fi
  note "Worker: $STATE_WORKER、$AUDIT_WORKER、$AUTH_WORKER、$API_WORKER、$MONITOR_WORKER"

  if [[ -n "$(setting RAG_ALERT_EMAIL_TO)" && -z "$(setting RAG_ALERT_EMAIL_FROM)" ]] || [[ -z "$(setting RAG_ALERT_EMAIL_TO)" && -n "$(setting RAG_ALERT_EMAIL_FROM)" ]]; then
    attention 'RAG_ALERT_EMAIL_TO と RAG_ALERT_EMAIL_FROM は、片方だけでは使われません。メールで通知を受け取るときは、両方を設定してください。'
  fi
}

# ------------------------------------------------------------
# signin: Cloudflare にサインインしているかを確かめる
# ------------------------------------------------------------

# API トークンに付ける権限です。名前は、次のページの表記に合わせています。
#   https://developers.cloudflare.com/fundamentals/api/reference/permissions/
API_TOKEN_PERMISSIONS='アカウントの権限（Account）
  Edit: Workers Scripts、D1、Queues、Workers R2 Storage、Vectorize、Workers AI、AI Gateway、Turnstile、
        Billing、Notifications、Email Sending、Email Routing Addresses
  Read: Account Settings
ゾーンの権限（Zone）
  Edit: Zone、Zone WAF、SSL and Certificates、DNS、Workers Routes'

# 権限の一部を入れた状態で、API トークンを作る画面を開く URL です。
#   使えるキーは、次のページに載っているものだけです。載っていない権限は、画面で足してもらいます。
#   https://developers.cloudflare.com/fundamentals/api/how-to/account-owned-token-template/
api_token_url() {
  node -e '
const edit = ["billing", "workers_scripts", "workers_routes", "workers_r2", "d1", "queues", "dns", "zone", "ssl_and_certificates"]
const permissions = [{ key: "account_settings", type: "read" }, ...edit.map(key => ({ key, type: "edit" }))]
process.stdout.write(`https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=${encodeURIComponent(JSON.stringify(permissions))}&accountId=*&zoneId=all&name=base-rag-api-setup`)'
}

api_token_steps() {
  printf '%s\n' "1. 上のページを開きます。権限の一部が入った状態で、API トークンを作る画面が開きます。
2. 次の権限のうち、画面に入っていないものを足します。
     ${API_TOKEN_PERMISSIONS//$'\n'/$'\n'     }
   権限が足りないと、その手順のコマンドが権限のエラーで止まります。エラーに出た権限を足してください。
3. トークンを作り、表示された値をコピーします。値は 1 回だけ表示されます。"
}

# サインインの案内に使う文です。destroy.sh は、消す作業に合う文に変えます。
SIGNIN_PURPOSE='このスクリプトは、cf コマンドで Cloudflare のリソースを作ります。'
SIGNIN_DRY_RUN='--dry-run なので、今の状態を問い合わせずに、作るものをすべて表示します。'

# スクリプトがサインインしたことと、API トークンを案内したことを記録します。
SIGNED_IN_BY_SCRIPT=0
record_signin() {
  SIGNED_IN_BY_SCRIPT=1
  if keeps_record; then record_made created signin cf; fi
}
remember_api_token() {
  if keeps_record; then state_set guided.api-token yes; fi
}

signin_guide() {
  manual_guide 'Cloudflare にサインインする' \
    "$SIGNIN_PURPOSE
そのために、cf があなたのアカウントを操作できるようにします。" \
    'サインインには、本人がブラウザーで許可するか、本人が API トークンを発行する必要があります。
スクリプトが代わりに行うことはできません。' \
    "API トークンを作るページ: $(api_token_url)" \
    "端末から実行できるとき
  端末から $SCRIPT_NAME を実行すると、ブラウザーでの許可と API トークンの入力のどちらかを選べます。

端末から実行できないとき（CI など）
$(indent_text "$(api_token_steps)")
  4. トークンを、環境変数 CLOUDFLARE_API_TOKEN で渡します。production.env には書きません。" \
    'サインインすると、スクリプトが cf auth whoami で確かめます。'
}

# 端末で、サインインの方法を選んでもらい、サインインが済むまで続けます。やめると答えたときは 0 以外を返します。
signin_interactively() {
  if [[ -n "${CLOUDFLARE_API_TOKEN:-}" ]]; then
    note '環境変数 CLOUDFLARE_API_TOKEN のトークンでは、サインインできませんでした。別の方法でサインインします。'
    unset CLOUDFLARE_API_TOKEN
  fi
  note "${SIGNIN_PURPOSE}cf があなたのアカウントを操作できるように、サインインします。"
  note 'アカウントをまだ持っていないときは、先に https://dash.cloudflare.com/sign-up で作ってください。'
  local record
  while true; do
    record=''
    note '1. ブラウザーで許可する。ブラウザーが開かないときは、表示された URL を、ほかの機器のブラウザーで開いてもかまいません'
    note '2. API トークンを入力する'
    ask 'サインインの方法の番号（やめるときは s）' 1
    case "$REPLY_TEXT" in
      1)
        # ブラウザーでの許可を待つので、端末につないだまま実行します。
        (cd "$REPO_ROOT" && "$CF_BIN" auth login) || note 'cf auth login が失敗しました。'
        record=login
        ;;
      2)
        say ''
        note "開くページ: $(api_token_url)"
        indent_text "$(api_token_steps)"
        ask_hidden 'API トークン（入力した文字は表示されません）'
        REPLY_TEXT="$(trim "$REPLY_TEXT")"
        if [[ -z "$REPLY_TEXT" ]]; then continue; fi
        # この実行のあいだだけ使います。ファイルには書きません。
        export CLOUDFLARE_API_TOKEN="$REPLY_TEXT"
        REPLY_TEXT=''
        record=token
        ;;
      s | S) return 1 ;;
      *) continue ;;
    esac
    if cf_signed_in; then
      # destroy.sh が、サインアウトするか、API トークンの消し方を案内するために使います。
      if [[ "$record" == login ]]; then record_signin; else remember_api_token; fi
      return 0
    fi
    unset CLOUDFLARE_API_TOKEN
    note 'サインインを確かめられませんでした。もう一度、方法を選んでください。'
  done
}

step_signin() {
  sign_in
  if [[ $CF_SIGNED_IN -eq 1 ]]; then begin_account_record; fi
}

# サインインしていることと、操作するアカウントを確かめます。
sign_in() {
  if ! cf_available; then
    CF_SIGNED_IN=0
    return 0
  fi

  if cf_signed_in; then
    CF_SIGNED_IN=1
  elif [[ $DRY_RUN -eq 1 ]]; then
    CF_SIGNED_IN=0
    note 'Cloudflare にサインインしていません。'
    note "$SIGNIN_DRY_RUN"
    return 0
  elif [[ $INTERACTIVE -eq 1 ]] && signin_interactively; then
    CF_SIGNED_IN=1
  else
    if [[ $INTERACTIVE -ne 1 ]]; then
      signin_guide
      remember_api_token
    fi
    MANUAL_ITEMS+=('signin|Cloudflare にサインインする')
    stop_for_manual 'Cloudflare にサインインする'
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

  if [[ "$count" == 0 && $INTERACTIVE -eq 1 && $DRY_RUN -eq 0 ]]; then
    note '使えるアカウントの一覧を取得できなかったので、操作するアカウントの ID を入力します。'
    note '開くページ: https://dash.cloudflare.com/?to=/:account/workers-and-pages'
    note 'Account Details にある Account ID の横のボタンで、ID をコピーします。'
    while true; do
      ask 'アカウントの ID（32 文字）'
      if [[ "$REPLY_TEXT" =~ ^[0-9a-f]{32}$ ]]; then break; fi
    done
    save_setting CLOUDFLARE_ACCOUNT_ID "$REPLY_TEXT"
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
# zone: ゾーンが有効かを確かめる
# ------------------------------------------------------------

ZONE_STATUS=''       # active、pending など。ゾーンがなければ空です
ZONE_NAMESERVERS=''  # Cloudflare が割り当てたネームサーバーです
ZONE_PLAN=''         # ゾーンのプランの名前です

# 手作業の案内のあとに、ゾーンが有効になったかを確かめます。
#   利用者が操作を済ませたと答えたときは、ネームサーバーをすぐに調べるように、Cloudflare にも頼みます。
#   Free のゾーンでは 1 時間に 1 回しか頼めないので、1 回の実行では 1 回だけにします。頼めなくても、Cloudflare は定期的に調べます。
ZONE_CHECK_REQUESTED=0
zone_is_ready() {
  if zone_is_active; then return 0; fi
  if [[ $MANUAL_ENTERED -eq 1 && $ZONE_CHECK_REQUESTED -eq 0 && -n "$ZONE_ID" ]]; then
    ZONE_CHECK_REQUESTED=1
    cf_exec "$REPO_ROOT" zones activation-check activate --zone "$ZONE_ID" || true
    zone_is_active
    return
  fi
  if [[ $MANUAL_ENTERED -eq 1 ]]; then note "ゾーンの今の状態: ${ZONE_STATUS:-まだ追加されていません}"; fi
  return 1
}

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
    record_made found zone "$ZONE" "$ZONE_ID"
    kept "ゾーン $ZONE（有効です。プラン: ${ZONE_PLAN:-不明}）"
    zone_notes
    return 0
  fi

  local purpose="認可サーバー（$AUTH_HOST）と API（$API_HOST）を公開するドメインを、Cloudflare で管理します。
Worker に付けるホスト名、WAF のルール、クライアント証明書は、Cloudflare で有効になったゾーンにだけ設定できます。"
  local reason='ドメインのネームサーバーを Cloudflare に切り替える操作は、ドメインを買った会社（レジストラ）の管理画面で行います。
スクリプトは、その画面を操作できません。'
  local verification='スクリプトが cf zones list で、ゾーンの状態が active になったことを確かめます。
ネームサーバーの切り替えが反映されるまでは、active になりません。
待つあいだにこのスクリプトを止めてもかまいません。もう一度実行すると、ここから続けられます。'

  if [[ -n "$ZONE_STATUS" ]]; then
    record_made found zone "$ZONE" "$ZONE_ID"
  else
    # ゾーンがまだありません。追加はスクリプトでも行えるので、行ってよいかを確かめます。
    note "ゾーン $ZONE は、まだ Cloudflare に登録されていません。"
    if [[ $DRY_RUN -eq 0 ]] && confirm "ゾーン $ZONE を、このスクリプトで Cloudflare に追加しますか（プランは Free）" y; then
      cf_create zone "$ZONE" zones create --name "$ZONE" --account-id "$CLOUDFLARE_ACCOUNT_ID" --type full
      changed "ゾーン $ZONE（Cloudflare に追加）"
      zone_is_active || true
      record_made created zone "$ZONE" "$ZONE_ID"
    fi
  fi

  if [[ -z "$ZONE_STATUS" ]]; then
    manual_step zone blocking zone_is_ready "ゾーン $ZONE を Cloudflare に追加し、ネームサーバーを切り替える" \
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
    manual_step zone blocking zone_is_ready "ゾーン $ZONE のネームサーバーを Cloudflare に切り替える" \
      "$purpose" "$reason" \
      "レジストラの管理画面（ドメインを買った会社のサイト）
ゾーンの状態を見るページ: https://dash.cloudflare.com/?to=/:account/:zone/" \
      "1. レジストラの管理画面で、$ZONE のネームサーバーを次の値に書き換えます。
${ZONE_NAMESERVERS:-     （ネームサーバーの名前を取得できませんでした。上のページで確かめてください）}
2. 書き換えたら、反映されるまで待ちます。今の状態は ${ZONE_STATUS} です。" \
      "$verification"
  fi
  if [[ "$MANUAL_RESULT" == done ]]; then
    # 利用者が手で追加したゾーンは、はじめからあったものとして記録します。
    record_made found zone "$ZONE" "$ZONE_ID"
    zone_notes
  fi
}

# ゾーンが決まったあとに、アカウントとプランの注意を出します。
zone_notes() {
  if [[ -n "${ZONE_ACCOUNT:-}" && -n "$(setting CLOUDFLARE_ACCOUNT_ID)" && "$ZONE_ACCOUNT" != "$CLOUDFLARE_ACCOUNT_ID" ]]; then
    attention "ゾーン $ZONE は、CLOUDFLARE_ACCOUNT_ID とは別のアカウントにあります。Worker とゾーンは、同じアカウントに置いてください。"
  fi
  state_set zone.id "$ZONE_ID"
  # production.env をなくしても、destroy.sh がどのゾーンに構築したかを確かめられるようにします。
  state_set zone.name "$ZONE"
}
