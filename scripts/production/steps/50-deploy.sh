#!/usr/bin/env bash
# shellcheck shell=bash
#
# 5 つの Worker をデプロイする手順と、クライアント証明書を使う接続（mTLS）を用意する手順です。
# setup.sh が読み込みます。単体では実行しません。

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

  local -a arguments=(deploy --prebuilt --message 'scripts/production/setup.sh')
  if [[ ${#secret_names[@]} -gt 0 ]]; then
    # シークレットは、所有者だけが読める一時ファイルに書いて渡します。デプロイが終わったら、すぐに消します。
    secrets_file="$(secret_temp_file "deploy-$worker")"
    node "$HELPERS_DIR/store.mjs" deploy-file "$SECRETS_FILE" "$secrets_file" "${secret_names[@]}" || die "Worker $worker に渡すシークレットを用意できませんでした。"
    arguments+=(--secrets-file "$secrets_file")
  fi
  until cf_exec "$dir" "${arguments[@]}"; do
    show_cf_failure "${arguments[@]}"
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
      exit 1
    fi
  done
  if [[ -n "$secrets_file" ]]; then rm -f "$secrets_file"; fi
  state_set "deploy.$worker" "$marker"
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

# 管理用のサーバーが使う、クライアント証明書のファイルです。
ADMIN_KEY_FILE=''
ADMIN_CSR_FILE=''
ADMIN_CERT_FILE=''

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
  id="$(state_get mtls.certificateId)"
  [[ -n "$id" ]] || return 1
  can_lookup || return 0
  cf_read ssl client-certificates get "$id" --zone "$(zone_ref)" || return 1
  CERT_STATUS="$(json_query "$CF_OUT" '(d && d.result && d.success !== undefined ? d.result : d)?.status')"
  [[ "$CERT_STATUS" == active ]]
}

# 秘密鍵と署名要求（CSR）を作り、Cloudflare が管理する CA に証明書を発行してもらいます。
issue_client_certificate() {
  local admin_id="$1" days body certificate id expires
  days="$(client_cert_days)"

  if [[ $DRY_RUN -eq 1 ]]; then
    note "--dry-run なので実行しません: openssl req -new -newkey rsa:2048 -nodes -keyout $ADMIN_KEY_FILE -out $ADMIN_CSR_FILE -subj /CN=$admin_id"
    note "--dry-run なので実行しません: cf ssl client-certificates create --zone $(zone_ref) --body <CSR と有効期間（${days} 日）>"
    changed "クライアント証明書（発行。有効期間は ${days} 日）"
    return 0
  fi

  mkdir -p "$STATE_DIR"
  chmod 700 "$STATE_DIR"
  # 作り直すときは、前の鍵と証明書を、日時を付けた名前で残します。どの証明書を使っていたかを、あとで確かめられるようにするためです。
  if [[ -f "$ADMIN_KEY_FILE" || -f "$ADMIN_CERT_FILE" ]]; then
    local stamp
    stamp="$(date -u +%Y%m%dT%H%M%SZ)"
    if [[ -f "$ADMIN_KEY_FILE" ]]; then mv "$ADMIN_KEY_FILE" "$ADMIN_KEY_FILE.$stamp"; fi
    if [[ -f "$ADMIN_CERT_FILE" ]]; then mv "$ADMIN_CERT_FILE" "$ADMIN_CERT_FILE.$stamp"; fi
    note "前の鍵と証明書を、末尾に $stamp を付けた名前で残しました。"
  fi

  # 秘密鍵は手元で作ります。Cloudflare には、公開鍵を入れた署名要求だけを送ります。
  (umask 077 && openssl req -new -newkey rsa:2048 -nodes -keyout "$ADMIN_KEY_FILE" -out "$ADMIN_CSR_FILE" -subj "/CN=$admin_id" >/dev/null 2>&1) ||
    die 'クライアント証明書の秘密鍵と署名要求を作れませんでした。' 'openssl のバージョンを確かめてください。'
  chmod 600 "$ADMIN_KEY_FILE"

  body="$(node -e 'process.stdout.write(JSON.stringify({ csr: require("node:fs").readFileSync(process.argv[1], "utf8"), validity_days: Number(process.argv[2]) }))' "$ADMIN_CSR_FILE" "$days")"
  cf_change ssl client-certificates create --zone "$(zone_ref)" --body "$body"
  json_assign "$CF_OUT" \
    certificate='(d && d.result && d.success !== undefined ? d.result : d)?.certificate ?? ""' \
    id='(d && d.result && d.success !== undefined ? d.result : d)?.id ?? ""' \
    expires='(d && d.result && d.success !== undefined ? d.result : d)?.expires_on ?? ""'
  if [[ -z "$certificate" || -z "$id" ]]; then
    die 'Cloudflare の応答から、発行された証明書を読めませんでした。' \
      'ダッシュボードの SSL/TLS > Client Certificates で、証明書が発行されているかを確かめてください。'
  fi
  printf '%s\n' "$certificate" >"$ADMIN_CERT_FILE"
  chmod 600 "$ADMIN_CERT_FILE"
  state_set mtls.certificateId "$id"
  state_set mtls.expiresOn "$expires"
  changed "クライアント証明書（発行。ID は ${id}、期限は ${expires:-不明}）"
}

# 証明書を求めるホスト名を、ゾーンの mTLS の設定に足します。
enable_mtls_hosts() {
  local current='[]' body
  if can_lookup; then
    cf_must_read ssl certificate-authorities hostname-associations get --zone "$(zone_ref)"
    current="$(json_query "$CF_OUT" '(d && d.result && d.success !== undefined ? d.result : d)?.hostnames ?? []')"
    if [[ -z "$current" ]]; then current='[]'; fi
  fi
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

  local admin_id previous_id='' current_id
  admin_id="${RAG_ADMIN_CLIENT_ID:-$PREFIX-admin}"
  ADMIN_KEY_FILE="$STATE_DIR/admin-client.key"
  ADMIN_CSR_FILE="$STATE_DIR/admin-client.csr"
  ADMIN_CERT_FILE="$STATE_DIR/admin-client.pem"

  # 1. クライアント証明書
  if [[ "${RAG_RENEW_CLIENT_CERTIFICATE:-}" == 1 ]]; then
    note 'RAG_RENEW_CLIENT_CERTIFICATE=1 が指定されたので、新しいクライアント証明書を発行します。'
    previous_id="$(state_get mtls.certificateId)"
    issue_client_certificate "$admin_id"
  elif [[ -f "$ADMIN_KEY_FILE" && -f "$ADMIN_CERT_FILE" ]] && certificate_is_active; then
    kept "クライアント証明書（ID は $(state_get mtls.certificateId)、期限は $(state_get mtls.expiresOn)）"
  elif [[ -f "$ADMIN_KEY_FILE" && -f "$ADMIN_CERT_FILE" && -n "$(state_get mtls.certificateId)" ]]; then
    # 証明書が失効しているか、期限が切れています。運用担当者が失効させたのかもしれないので、勝手には作り直しません。
    note "記録してあるクライアント証明書が、有効ではありません（状態: ${CERT_STATUS:-不明}）。"
    if [[ $INTERACTIVE -eq 1 && $DRY_RUN -eq 0 ]] && ask_yes_no '新しいクライアント証明書を発行しますか。管理用のサーバーの鍵と証明書は、新しいものに入れ替えることになります'; then
      issue_client_certificate "$admin_id"
    else
      attention "クライアント証明書が有効ではないので、管理用のサーバーは接続できません。新しい証明書を発行するときは、RAG_RENEW_CLIENT_CERTIFICATE=1 を付けて mtls の手順を実行してください。"
    fi
  else
    issue_client_certificate "$admin_id"
  fi

  # 2. 証明書を求めるホスト名
  enable_mtls_hosts

  # 3. 管理用のサーバーのクライアント。発行した証明書だけで認証できるように、証明書を登録します。
  if [[ $DRY_RUN -eq 1 && ! -f "$ADMIN_CERT_FILE" ]]; then
    changed "クライアント $admin_id（登録）"
  elif [[ -f "$ADMIN_CERT_FILE" ]]; then
    if [[ -z "$AUTH_DB_ID" && $DRY_RUN -eq 0 ]]; then
      die "認可サーバーの D1 データベース $AUTH_DB が見つかりません。" "先に、次のコマンドでデータベースを作ってください: $SETUP_COMMAND --step d1"
    fi
    unset REG_APP_ID REG_MONITOR_ID REG_USER_ID
    export REG_ADMIN_ID="$admin_id" REG_ADMIN_NAME="$PREFIX の管理用サーバー" REG_ADMIN_CERTIFICATE="$ADMIN_CERT_FILE" REG_KNOWN
    REG_KNOWN="$(known_clients "$admin_id")"
    run_register
    report_clients
    unset REG_ADMIN_ID
  fi

  note "クライアント証明書: $ADMIN_CERT_FILE"
  note "秘密鍵: $ADMIN_KEY_FILE"
  note '秘密鍵は、管理用のサーバーに安全な方法で移してください。Cloudflare には送っていないので、なくすと取り出せません。'
  note "管理用のサーバーは、$AUTH_MTLS_HOST でトークンを受け取り、$API_MTLS_HOST に質問を送ります。"

  # 証明書を発行し直したときは、前の証明書の扱いを案内します。
  current_id="$(state_get mtls.certificateId)"
  if [[ $DRY_RUN -eq 0 && -n "$previous_id" && "$previous_id" != "$current_id" ]]; then
    note "管理用のクライアントの登録は、新しい証明書に切り替わりました。前の証明書（ID は $previous_id）では、新しいトークンを受け取れません。"
    note '管理用のサーバーの鍵と証明書を、新しいものに入れ替えてください。'
    note '前の証明書は、Cloudflare ではまだ有効です。入れ替えが済んだら、次のコマンドで失効させてください。'
    note "  $(quote_args "$CF_BIN") ssl client-certificates delete $previous_id --zone $ZONE"
    attention "前のクライアント証明書（ID は $previous_id）を、まだ失効させていません。管理用のサーバーの入れ替えが済んだら、失効させてください。"
  fi
}
