#!/usr/bin/env bash
# shellcheck shell=bash
#
# 5 つの Worker をデプロイする手順と、クライアント証明書を使う接続（mTLS）を用意する手順です。
# setup.sh と destroy.sh が読み込みます。単体では実行しません。

# ------------------------------------------------------------
# deploy: 5 つの Worker をデプロイする
# ------------------------------------------------------------

worker_name_of() {
  case "$1" in
    state) printf '%s' "$STATE_WORKER" ;;
    audit) printf '%s' "$AUDIT_WORKER" ;;
    auth) printf '%s' "$AUTH_WORKER" ;;
    api) printf '%s' "$API_WORKER" ;;
    monitor) printf '%s' "$MONITOR_WORKER" ;;
    *) die "分からない Worker です: $1" ;;
  esac
}

# Worker が Cloudflare にあるかどうかを返します。問い合わせられないときは、あるものとして扱います。
worker_is_deployed() {
  can_lookup || return 0
  cf_read workers versions list --worker "$1" --per-page 1
}

# ビルドした設定が、本番の設定になっているかを確かめます。
#   設定が環境変数として渡っていないと、Worker は手元の開発用の値（http://localhost）でビルドされます。
check_built_settings() {
  local worker="$1" info="$2" built_issuer
  case "$worker" in
    auth | api | monitor)
      built_issuer="$(json_query "$info" 'd.texts.ISSUER')"
      if [[ "$built_issuer" != "$ISSUER" ]]; then
        die "Worker $worker の設定が、本番の値になっていません（ISSUER が $built_issuer です。$ISSUER になるはずです）。" \
          "$ENV_FILE の RAG_ZONE を確かめてください。"
      fi
      ;;
  esac
  [[ $DRY_RUN -eq 0 ]] || return 0
  case "$worker" in
    auth)
      json_true "$info" "d.domains.includes($(js_string "$AUTH_HOST"))" || die "Auth Worker の設定に、ホスト名 $AUTH_HOST がありません。"
      json_true "$info" 'd.texts.TURNSTILE_SITE_KEY !== ""' || die 'Auth Worker の設定に、Turnstile のサイトキーがありません。' \
        "先に、次のコマンドで Turnstile ウィジェットを用意してください: $SETUP_COMMAND --step turnstile"
      ;;
    api)
      json_true "$info" "d.domains.includes($(js_string "$API_HOST"))" || die "API Worker の設定に、ホスト名 $API_HOST がありません。"
      json_true "$info" '(JSON.parse(d.texts.AUTH_JWKS).keys ?? []).length > 0' || die 'API Worker の設定に、認可サーバーの公開鍵がありません。' \
        "先に、次のコマンドでシークレットを用意してください: $SETUP_COMMAND --step secrets"
      ;;
  esac
}

# record_worker <Worker の名前>: デプロイする前に、その名前の Worker がすでにあるかどうかを記録します。
#   はじめからあった Worker を書き換えるときは、destroy.sh が戻し方を案内できるように、今動いているバージョンを残します。
record_worker() {
  local name="$1" origin
  origin="$(made_origin worker "$name")"
  if [[ "$origin" == created ]]; then return 0; fi
  list_workers
  if ! json_true "$WORKERS_JSON" "d.some(row => row.name === $(js_string "$name"))"; then
    record_made created worker "$name"
  elif [[ "$origin" != changed ]]; then
    # 一覧の先頭が、今動いているデプロイです。2 つのバージョンに分けて動かしていることもあります。
    cf_must_read workers deployments list --worker "$name" --per-page 1
    record_made changed worker "$name" '' "$(json_query "$CF_OUT" 'JSON.stringify({ versions: ((d?.result ?? d)?.deployments ?? rows)[0]?.versions ?? [] })')"
  fi
}

# record_certificates <Worker の名前>: setup.sh が作った Worker のホスト名に付いた証明書を記録します。
#   ホスト名を変えたときも、Worker を消してデプロイし直したときも、前の証明書は残ります。destroy.sh は、この記録を見て、前の証明書も消します。
record_certificates() {
  local name="$1" host id
  [[ "$(made_origin worker "$name")" == created ]] || return 0
  cf_read workers get "$name" || return 0
  while read -r host id; do
    if [[ -n "$host" ]]; then record_made created cert-pack "$host${id:+ $id}" "$id"; fi
  done < <(json_query "$CF_OUT" '((d?.result?.references ?? d?.references)?.domains ?? []).map(domain => `${domain.zone_name}/${domain.hostname} ${domain.certificate_id ?? ""}\n`).join("")')
}

deploy_worker() {
  local worker="$1" dir="$WORKERS_DIR/$1" expected info name mode fingerprint secrets digest='' marker known secret secrets_file=''
  expected="$(worker_name_of "$worker")"

  if ! cf_available; then
    # --dry-run で、依存パッケージをまだ入れていないときだけ、ここを通ります。
    changed "Worker $expected（デプロイ）"
    return 0
  fi

  # ビルドは、手元の .cloudflare/ に書き出すだけで、Cloudflare には何も送りません。設定の誤りを見つけるために、--dry-run でも行います。
  if ! cf_exec "$dir" build; then
    show_cf_failure build
    die "Worker $worker をビルドできませんでした。" "次のコマンドで、エラーを確かめてください: (cd $(quote_args "$dir") && $(quote_args "$CF_BIN") build)"
  fi
  info="$(node "$HELPERS_DIR/build-output.mjs" "$dir")" || die "Worker $worker のビルドの結果を読めませんでした。"
  json_assign "$info" name=d.name mode=d.mode fingerprint=d.fingerprint secrets='d.secrets.join(" ")'
  [[ "$name" == "$expected" ]] || die "Worker $worker の名前が、設定と違います（ビルドの結果は $name、設定は $expected）。"
  [[ "$mode" == production ]] || die "Worker $worker が、本番用ではない設定（$mode）でビルドされました。"
  check_built_settings "$worker" "$info"

  # Worker が使うシークレットは、設定（cloudflare.config.ts）から読み取った名前で、保管ファイルから取り出します。
  local -a secret_names=()
  read -r -a secret_names <<<"$secrets"
  if [[ ${#secret_names[@]} -gt 0 ]]; then
    if [[ -f "$SECRETS_FILE" ]]; then
      for secret in "${secret_names[@]}"; do
        if ! secret_has "$secret"; then
          if [[ $DRY_RUN -eq 1 ]]; then continue; fi
          die "Worker $worker が使うシークレット $secret が、保管ファイルにありません。" \
            "先に、次のコマンドでシークレットを用意してください: $SETUP_COMMAND --step secrets"
        fi
      done
      digest="$(node "$HELPERS_DIR/store.mjs" secret-digest "$SECRETS_FILE" "${secret_names[@]}")"
    elif [[ $DRY_RUN -eq 0 ]]; then
      die "シークレットの保管ファイルがありません: $SECRETS_FILE" \
        "先に、次のコマンドでシークレットを用意してください: $SETUP_COMMAND --step secrets"
    fi
  fi

  # ビルドの結果とシークレットが前回のデプロイと同じなら、デプロイし直しません。
  marker="$fingerprint:$digest"
  known="$(state_get "deploy.$worker")"
  if [[ "$known" == "$marker" && "${RAG_FORCE_DEPLOY:-}" != 1 ]] && worker_is_deployed "$expected"; then
    kept "Worker $expected（前回のデプロイと同じ内容です）"
    return 0
  fi

  if [[ $DRY_RUN -eq 1 ]]; then
    if [[ ${#secret_names[@]} -gt 0 ]]; then
      note "--dry-run なので実行しません: (cd workers/$worker && cf deploy --prebuilt --secrets-file <シークレットを書いた一時ファイル>)"
    else
      note "--dry-run なので実行しません: (cd workers/$worker && cf deploy --prebuilt)"
    fi
    changed "Worker $expected（デプロイ）"
    return 0
  fi

  local -a arguments=(deploy --prebuilt --message 'setup.sh')
  if [[ ${#secret_names[@]} -gt 0 ]]; then
    # シークレットは、所有者だけが読める一時ファイルに書いて渡します。デプロイが終わったら、すぐに消します。
    secrets_file="$(secret_temp_file "deploy-$worker")"
    node "$HELPERS_DIR/store.mjs" deploy-file "$SECRETS_FILE" "$secrets_file" "${secret_names[@]}" || die "Worker $worker に渡すシークレットを用意できませんでした。"
    arguments+=(--secrets-file "$secrets_file")
  fi
  record_worker "$expected"
  until cf_exec "$dir" "${arguments[@]}"; do
    show_cf_failure "${arguments[@]}"
    # 次の案内を見て、利用者が DNS レコードを消すことがあります。destroy.sh が、戻し方を案内します。
    state_set guided.deploy yes
    {
      problem "Worker $expected をデプロイできませんでした。"
      note '「リソースが見つからない」というエラーのときは、D1、Queue、R2、Vectorize の手順が済んでいるかを確かめてください。'
      note 'workers.dev のサブドメインがないというエラーのときは、次のページを開いて登録してください。'
      note '  https://dash.cloudflare.com/?to=/:account/workers-and-pages'
      note 'ホスト名の DNS レコードがすでにあるというエラーのときは、ダッシュボードの DNS のページで、そのレコードを消してください。'
      note 'ダッシュボードで Worker を書き換えたあとは、cf が上書きを止めることがあります。そのときは、エラーの案内に従ってください。'
    } >&2
    if ! ask_retry; then
      if [[ -n "$secrets_file" ]]; then rm -f "$secrets_file"; fi
      # はじめてのデプロイが失敗して、Worker ができていないときは、作ったという記録を取り消します。
      WORKERS_JSON=''
      if [[ "$(made_origin worker "$expected")" == created ]] && list_workers && ! json_true "$WORKERS_JSON" "d.some(row => row.name === $(js_string "$expected"))"; then forget_made worker "$expected"; fi
      exit 1
    fi
  done
  if [[ -n "$secrets_file" ]]; then rm -f "$secrets_file"; fi
  state_set "deploy.$worker" "$marker"
  record_certificates "$expected"
  changed "Worker $expected（デプロイ）"
}

step_deploy() {
  local worker
  # 呼ばれる側を先にデプロイします。state と audit は、ほかの Worker から呼ばれます。
  # Auth は API より先にデプロイします。Monitor は、台帳と監査用のデータベースを読むので最後です。
  note "デプロイする順: ${PRODUCTION_WORKERS[*]}"
  for worker in "${PRODUCTION_WORKERS[@]}"; do
    deploy_worker "$worker"
  done

  if [[ $DRY_RUN -eq 0 ]]; then
    note "ホスト名（$AUTH_HOST、$API_HOST など）は、Worker のカスタムドメインとして設定されます。"
    note 'DNS のレコードと証明書は、Cloudflare が自動で作ります。はじめてのデプロイでは、使えるようになるまで数分かかることがあります。'
  fi
}

# ------------------------------------------------------------
# mtls: クライアント証明書を使う接続を用意する
# ------------------------------------------------------------

# いま扱っているクライアント証明書です。use_certificate が、管理用のサーバーのものか、アプリのサーバーのものに切り替えます。
CERT_KEY_FILE=''
CERT_CSR_FILE=''
CERT_FILE=''
# 作業の記録のキーの先頭と、表示に使う持ち主の名前です。
CERT_STATE=''
CERT_OWNER=''

# use_certificate <admin|app>: 以降の操作が扱う証明書を選びます。
#   管理用のサーバーの記録のキーは、前の版と同じ mtls.certificateId のままにしています。
use_certificate() {
  case "$1" in
    admin) CERT_STATE='mtls' CERT_OWNER='管理用のサーバー' ;;
    app) CERT_STATE='mtls.app' CERT_OWNER='アプリのサーバー' ;;
    *) die "証明書の種類が分かりません: $1" ;;
  esac
  CERT_KEY_FILE="$STATE_DIR/$1-client.key"
  CERT_CSR_FILE="$STATE_DIR/$1-client.csr"
  CERT_FILE="$STATE_DIR/$1-client.pem"
}

# クライアント証明書の有効期間（日数）です。RAG_CLIENT_CERT_DAYS で変えられます。
client_cert_days() {
  local days="${RAG_CLIENT_CERT_DAYS:-365}"
  [[ "$days" =~ ^[0-9]+$ && "$days" -ge 1 && "$days" -le 5475 ]] || die "RAG_CLIENT_CERT_DAYS の値を使えません: $days" '1 から 5475 までの日数を書いてください。'
  printf '%s' "$days"
}

# 記録してある証明書が、Cloudflare で有効（active）かどうかを返します。問い合わせられないときは、有効として扱います。
CERT_STATUS=''
certificate_is_active() {
  local id
  CERT_STATUS=''
  id="$(state_get "$CERT_STATE.certificateId")"
  [[ -n "$id" ]] || return 1
  can_lookup || return 0
  cf_read ssl client-certificates get "$id" --zone "$(zone_ref)" || return 1
  CERT_STATUS="$(json_query "$CF_OUT" '(d && d.result && d.success !== undefined ? d.result : d)?.status')"
  [[ "$CERT_STATUS" == active ]]
}

# 秘密鍵と署名要求（CSR）を作り、Cloudflare が管理する CA に証明書を発行してもらいます。
issue_client_certificate() {
  local client_id="$1" days body certificate id expires
  days="$(client_cert_days)"

  if [[ $DRY_RUN -eq 1 ]]; then
    note "--dry-run なので実行しません: openssl req -new -newkey rsa:2048 -nodes -keyout $CERT_KEY_FILE -out $CERT_CSR_FILE -subj /CN=$client_id"
    note "--dry-run なので実行しません: cf ssl client-certificates create --zone $(zone_ref) --body <CSR と有効期間（${days} 日）>"
    changed "${CERT_OWNER}のクライアント証明書（発行。有効期間は ${days} 日）"
    return 0
  fi

  mkdir -p "$STATE_DIR"
  chmod 700 "$STATE_DIR"
  # 作り直すときは、前の鍵と証明書を、日時を付けた名前で残します。どの証明書を使っていたかを、あとで確かめられるようにするためです。
  if [[ -f "$CERT_KEY_FILE" || -f "$CERT_FILE" ]]; then
    local stamp
    stamp="$(date -u +%Y%m%dT%H%M%SZ)"
    if [[ -f "$CERT_KEY_FILE" ]]; then mv "$CERT_KEY_FILE" "$CERT_KEY_FILE.$stamp"; fi
    if [[ -f "$CERT_FILE" ]]; then mv "$CERT_FILE" "$CERT_FILE.$stamp"; fi
    note "前の鍵と証明書を、末尾に $stamp を付けた名前で残しました。"
  fi

  # 秘密鍵は手元で作ります。Cloudflare には、公開鍵を入れた署名要求だけを送ります。
  (umask 077 && openssl req -new -newkey rsa:2048 -nodes -keyout "$CERT_KEY_FILE" -out "$CERT_CSR_FILE" -subj "/CN=$client_id" >/dev/null 2>&1) ||
    die 'クライアント証明書の秘密鍵と署名要求を作れませんでした。' 'openssl のバージョンを確かめてください。'
  chmod 600 "$CERT_KEY_FILE"

  body="$(node -e 'process.stdout.write(JSON.stringify({ csr: require("node:fs").readFileSync(process.argv[1], "utf8"), validity_days: Number(process.argv[2]) }))' "$CERT_CSR_FILE" "$days")"
  cf_change ssl client-certificates create --zone "$(zone_ref)" --body "$body"
  json_assign "$CF_OUT" \
    certificate='(d && d.result && d.success !== undefined ? d.result : d)?.certificate ?? ""' \
    id='(d && d.result && d.success !== undefined ? d.result : d)?.id ?? ""' \
    expires='(d && d.result && d.success !== undefined ? d.result : d)?.expires_on ?? ""'
  # 発行した証明書は、作り直して使わなくなったものも、destroy.sh がすべて失効させます。
  if [[ -n "$id" ]]; then record_made created client-cert "$ZONE/$id" "$id"; fi
  if [[ -z "$certificate" || -z "$id" ]]; then
    die 'Cloudflare の応答から、発行された証明書を読めませんでした。' \
      'ダッシュボードの SSL/TLS > Client Certificates で、証明書が発行されているかを確かめてください。'
  fi
  printf '%s\n' "$certificate" >"$CERT_FILE"
  chmod 600 "$CERT_FILE"
  state_set "$CERT_STATE.certificateId" "$id"
  state_set "$CERT_STATE.expiresOn" "$expires"
  changed "${CERT_OWNER}のクライアント証明書（発行。ID は ${id}、期限は ${expires:-不明}）"
}

# ensure_client_certificate <クライアント ID> <発行し直す指定の変数名>
#   選んである証明書がなければ発行します。発行し直したときは、前の証明書の ID を PREVIOUS_CERT_ID に入れます。
PREVIOUS_CERT_ID=''
ensure_client_certificate() {
  local client_id="$1" renew_name="$2"
  PREVIOUS_CERT_ID=''
  if [[ "${!renew_name:-}" == 1 ]]; then
    note "$renew_name=1 が指定されたので、${CERT_OWNER}の新しいクライアント証明書を発行します。"
    PREVIOUS_CERT_ID="$(state_get "$CERT_STATE.certificateId")"
    issue_client_certificate "$client_id"
  elif [[ -f "$CERT_KEY_FILE" && -f "$CERT_FILE" ]] && certificate_is_active; then
    kept "${CERT_OWNER}のクライアント証明書（ID は $(state_get "$CERT_STATE.certificateId")、期限は $(state_get "$CERT_STATE.expiresOn")）"
  elif [[ -f "$CERT_KEY_FILE" && -f "$CERT_FILE" && -n "$(state_get "$CERT_STATE.certificateId")" ]]; then
    # 証明書が失効しているか、期限が切れています。運用担当者が失効させたのかもしれないので、勝手には作り直しません。
    note "記録してある${CERT_OWNER}のクライアント証明書が、有効ではありません（状態: ${CERT_STATUS:-不明}）。"
    if [[ $INTERACTIVE -eq 1 && $DRY_RUN -eq 0 ]] && ask_yes_no "新しいクライアント証明書を発行しますか。${CERT_OWNER}の鍵と証明書は、新しいものに入れ替えることになります"; then
      issue_client_certificate "$client_id"
    else
      attention "${CERT_OWNER}のクライアント証明書が有効ではないので、${CERT_OWNER}は接続できません。新しい証明書を発行するときは、$renew_name=1 を付けて mtls の手順を実行してください。"
    fi
  else
    issue_client_certificate "$client_id"
  fi
}

# 証明書を発行し直したときに、前の証明書の扱いを案内します。
explain_previous_certificate() {
  local current_id
  current_id="$(state_get "$CERT_STATE.certificateId")"
  if [[ $DRY_RUN -eq 0 && -n "$PREVIOUS_CERT_ID" && "$PREVIOUS_CERT_ID" != "$current_id" ]]; then
    note "${CERT_OWNER}のクライアントの登録は、新しい証明書に切り替わりました。前の証明書（ID は $PREVIOUS_CERT_ID）では、新しいトークンを受け取れません。"
    note "${CERT_OWNER}の鍵と証明書を、新しいものに入れ替えてください。"
    note '前の証明書は、Cloudflare ではまだ有効です。入れ替えが済んだら、次のコマンドで失効させてください。'
    note "  $(quote_args "$CF_BIN") ssl client-certificates delete $PREVIOUS_CERT_ID --zone $ZONE"
    attention "${CERT_OWNER}の前のクライアント証明書（ID は $PREVIOUS_CERT_ID）を、まだ失効させていません。${CERT_OWNER}の入れ替えが済んだら、失効させてください。"
  fi
}

# 証明書を求めるホスト名を、ゾーンの mTLS の設定に足します。
enable_mtls_hosts() {
  local current='[]' body
  if can_lookup; then
    cf_must_read ssl certificate-authorities hostname-associations get --zone "$(zone_ref)"
    current="$(json_query "$CF_OUT" '(d && d.result && d.success !== undefined ? d.result : d)?.hostnames ?? []')"
    if [[ -z "$current" ]]; then current='[]'; fi
  fi
  local host
  for host in "$AUTH_MTLS_HOST" "$API_MTLS_HOST"; do
    if json_true "$current" "d.includes($(js_string "$host"))"; then record_made found mtls-host "$ZONE/$host"; else record_made created mtls-host "$ZONE/$host"; fi
  done
  if json_true "$current" "[$(js_string "$AUTH_MTLS_HOST"), $(js_string "$API_MTLS_HOST")].every(host => d.includes(host))"; then
    kept "mTLS を有効にするホスト名（$AUTH_MTLS_HOST、$API_MTLS_HOST）"
    return 0
  fi
  # この操作は、ホスト名の一覧をまるごと置き換えます。今あるホスト名を残して、2 つを足します。
  body="$(json_query "$current" "JSON.stringify({ hostnames: [...new Set([...d, $(js_string "$AUTH_MTLS_HOST"), $(js_string "$API_MTLS_HOST")])] })")"
  cf_change ssl certificate-authorities hostname-associations update --zone "$(zone_ref)" --body "$body"
  changed "mTLS を有効にするホスト名（$AUTH_MTLS_HOST、$API_MTLS_HOST を追加）"
}

step_mtls() {
  if [[ "$MTLS" != on ]]; then
    note 'クライアント証明書を使う接続は、用意しません（RAG_MTLS=off）。'
    return 0
  fi
  resolve_zone_id
  find_auth_db

  local admin_id app_id uris
  admin_id="${RAG_ADMIN_CLIENT_ID:-$PREFIX-admin}"
  app_id="${RAG_APP_CLIENT_ID:-$PREFIX-app}"

  # 1. 証明書を求めるホスト名
  enable_mtls_hosts

  # 2. 管理用のサーバー。Client Credentials でトークンを受け取ります。発行した証明書だけで認証できるように、証明書を登録します。
  use_certificate admin
  ensure_client_certificate "$admin_id" RAG_RENEW_CLIENT_CERTIFICATE
  if [[ $DRY_RUN -eq 1 && ! -f "$CERT_FILE" ]]; then
    changed "クライアント $admin_id（登録）"
  elif [[ -f "$CERT_FILE" ]]; then
    require_auth_db
    unset REG_APP_ID REG_APP_CERTIFICATE REG_MONITOR_ID REG_USER_ID
    export REG_ADMIN_ID="$admin_id" REG_ADMIN_NAME="$PREFIX の管理用サーバー" REG_ADMIN_CERTIFICATE="$CERT_FILE" REG_KNOWN
    REG_KNOWN="$(known_clients "$admin_id")"
    run_register
    report_clients
    unset REG_ADMIN_ID
  fi
  note "クライアント証明書: $CERT_FILE"
  note "秘密鍵: $CERT_KEY_FILE"
  note '秘密鍵は、管理用のサーバーに安全な方法で移してください。Cloudflare には送っていないので、なくすと取り出せません。'
  note "管理用のサーバーは、$AUTH_MTLS_HOST でトークンを受け取り、$API_MTLS_HOST に質問を送ります。"
  explain_previous_certificate

  # 3. アプリのサーバー。利用者がログインする認可コードフローのトークンを、証明書に結び付けます（RAG_APP_SENDER=mtls のときだけ）。
  if [[ "$APP_SENDER" != mtls ]]; then return 0; fi
  uris="$(setting RAG_APP_REDIRECT_URIS)"
  if [[ -z "$uris" ]]; then
    skipped 'アプリのクライアントの登録（リダイレクト URI が設定されていません）'
    note "RAG_APP_REDIRECT_URIS を $ENV_FILE に書いてから、次のコマンドを実行します。"
    note "  $SETUP_COMMAND --step mtls"
    return 0
  fi
  valid_redirect_uris "$uris" || die "RAG_APP_REDIRECT_URIS の値を、リダイレクト URI として読めません: $uris" \
    'https:// で始まる URL を、コンマで区切って書いてください。手元の開発用には http://localhost も使えます。'
  use_certificate app
  ensure_client_certificate "$app_id" RAG_RENEW_APP_CLIENT_CERTIFICATE
  if [[ $DRY_RUN -eq 1 && ! -f "$CERT_FILE" ]]; then
    changed "クライアント $app_id（登録）"
  elif [[ -f "$CERT_FILE" ]]; then
    require_auth_db
    unset REG_ADMIN_ID REG_MONITOR_ID REG_USER_ID
    export REG_APP_ID="$app_id" REG_APP_NAME="$PREFIX のアプリ" REG_APP_REDIRECT_URIS="$uris" REG_APP_CERTIFICATE="$CERT_FILE" REG_KNOWN
    REG_KNOWN="$(known_clients "$app_id")"
    run_register
    report_clients
    unset REG_APP_ID REG_APP_CERTIFICATE
  fi
  note "アプリのクライアント ID: $app_id（クライアント証明書で認証します。PKCE も使います）"
  note "クライアント証明書: $CERT_FILE"
  note "秘密鍵: $CERT_KEY_FILE"
  note '秘密鍵は、アプリのサーバーに安全な方法で移してください。Cloudflare には送っていないので、なくすと取り出せません。'
  note "利用者のログインと同意は、ブラウザーが $AUTH_HOST で行います。"
  note "アプリのサーバーは、$AUTH_MTLS_HOST で認可コードをトークンに交換し、$API_MTLS_HOST に質問を送ります。audience には $API_AUDIENCE を指定します。"
  explain_previous_certificate
}

# 認可サーバーの D1 が見つからないときは、作り方を示して止まります。
require_auth_db() {
  if [[ -z "$AUTH_DB_ID" && $DRY_RUN -eq 0 ]]; then
    die "認可サーバーの D1 データベース $AUTH_DB が見つかりません。" "先に、次のコマンドでデータベースを作ってください: $SETUP_COMMAND --step d1"
  fi
}
