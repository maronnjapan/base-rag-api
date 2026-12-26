#!/usr/bin/env bash
# shellcheck shell=bash
#
# シークレットを用意する手順と、通知メールの手作業を案内する手順です。
# setup.sh が読み込みます。単体では実行しません。
#
# シークレットは 1 回だけ作り、.production/secrets.json に保管します。
# もう一度実行したときは、保管した値をそのまま使います。値を画面とコマンドの引数に出しません。

# このスクリプトが作るシークレットです。「名前:作り方」の形で書きます。
#   jwks は署名鍵（JWK Set）、random は 32 バイトの乱数です。
#   シークレットは名前で保管するので、Auth Worker と API Worker の PSEUDONYM_KEY は同じ値になります。
GENERATED_SECRETS=(
  OIDC_SIGNING_JWKS:jwks
  DPOP_NONCE_SECRET:random
  PSEUDONYM_KEY:random
  PROBE_CLIENT_SECRET:random
)

# 値を変えると利用者に影響が出るシークレットです。手元の保管ファイルにないときは、作る前に Cloudflare を調べます。
STABLE_SECRETS=(OIDC_SIGNING_JWKS PSEUDONYM_KEY)

# Build Output が読めないとき（--dry-run）に使う、Worker ごとのシークレットの一覧です。
# 実際にデプロイするときは、Worker の設定（cloudflare.config.ts）から読み取った一覧を使います。
declare -A DEFAULT_WORKER_SECRETS=(
  [state]=''
  [audit]=''
  [auth]='OIDC_SIGNING_JWKS DPOP_NONCE_SECRET PSEUDONYM_KEY TURNSTILE_SECRET'
  [api]='PSEUDONYM_KEY'
  [monitor]='PROBE_CLIENT_SECRET ALERT_WEBHOOK_URL'
)

# secret_from_env <名前>: 環境変数 RAG_SECRET_<名前> に値があれば、保管ファイルに入れます。
#   値は標準入力で渡します。入れたときは 0 を返します。
secret_from_env() {
  local name="$1" variable="RAG_SECRET_$1" status
  [[ -n "${!variable:-}" ]] || return 1
  if [[ $DRY_RUN -eq 1 ]]; then
    changed "シークレット $name（環境変数 $variable の値を保管）"
    return 0
  fi
  status="$(printf '%s' "${!variable}" | node "$HELPERS_DIR/store.mjs" secret-set "$SECRETS_FILE" "$name")" || die "シークレット $name を保管できませんでした。"
  if [[ "$status" == kept ]]; then
    kept "シークレット $name"
  else
    changed "シークレット $name（環境変数 $variable の値を保管）"
  fi
  return 0
}

# 手元にないシークレットが、デプロイ済みの Worker にあるときは止まります。
# 新しい値を作ると、Worker のシークレットが置き換わり、利用者に影響が出るためです。
guard_stable_secrets() {
  local name variable deployed=''
  local -a lost=()
  if [[ "${RAG_REGENERATE_SECRETS:-}" == 1 ]] || ! can_lookup; then return 0; fi
  for name in "${STABLE_SECRETS[@]}"; do
    variable="RAG_SECRET_$name"
    if secret_has "$name" || [[ -n "${!variable:-}" ]]; then continue; fi
    if [[ -z "$deployed" ]]; then
      # Worker がまだなければ、このコマンドは失敗します。そのときは、デプロイ済みのシークレットはないものとして進みます。
      if cf_read workers secrets list --worker "$AUTH_WORKER"; then deployed="$CF_OUT"; else deployed='[]'; fi
    fi
    if json_true "$deployed" "rows.some(row => row.name === $(js_string "$name"))"; then lost+=("$name"); fi
  done
  if [[ ${#lost[@]} -eq 0 ]]; then return 0; fi

  MANUAL_ITEMS+=("secrets-restore|シークレットの保管ファイルを戻す")
  {
    printf '\n手作業が残っているので、ここで止まります: シークレットの保管ファイルを戻す\n'
    printf '次のシークレットは、Worker %s には設定されていますが、手元の保管ファイルにはありません。\n' "$AUTH_WORKER"
    printf '  %s\n' "${lost[@]}"
    printf 'このまま進めると新しい値が作られ、Worker のシークレットが置き換わります。\n'
    printf '  OIDC_SIGNING_JWKS を置き換えると、発行済みのアクセストークンと ID トークンが、検証を通らなくなります。\n'
    printf '  PSEUDONYM_KEY を置き換えると、監査記録の利用者の仮名が変わり、過去の記録と突き合わせられなくなります。\n'
    printf '  利用者ごとの利用量も、新しい仮名で数え直されます。\n'
    printf '控えておいた secrets.json を次の場所に戻してから、続きから実行してください。\n'
    printf '  %s\n' "$SECRETS_FILE"
    printf '  %s --from secrets\n' "$SETUP_COMMAND"
    printf '控えがなく、置き換えてよいときは、環境変数 RAG_REGENERATE_SECRETS=1 を付けて実行してください。\n'
  } >&2
  exit 3
}

# 通知を送る Webhook の URL を用意します。使わないときは、disabled という文字列を入れます。
# Monitor Worker は、値が https:// で始まるときだけ Webhook に送ります。
ensure_webhook_secret() {
  if secret_from_env ALERT_WEBHOOK_URL; then return 0; fi
  if secret_has ALERT_WEBHOOK_URL; then
    kept 'シークレット ALERT_WEBHOOK_URL'
    return 0
  fi
  local value='disabled'
  if [[ $INTERACTIVE -eq 1 ]]; then
    note 'Monitor Worker が異常を見つけたときに通知を送る、Webhook の URL を決めます（チャットのサービスが発行する URL など）。'
    note 'URL を知っている人は誰でも通知を送れるので、シークレットとして保管します。入力した文字は、画面に表示されません。'
    while true; do
      ask_hidden 'Webhook の URL（使わないときは、何も入力せずに Enter キーを押してください）'
      if [[ -z "$REPLY_TEXT" ]]; then break; fi
      if [[ "$REPLY_TEXT" == https://* ]]; then
        value="$REPLY_TEXT"
        break
      fi
      note 'https:// で始まる URL を入力してください。'
    done
  fi
  if [[ "$value" == disabled ]]; then
    skipped '通知用の Webhook の設定（URL が指定されていません。あとで設定するときは、環境変数 RAG_SECRET_ALERT_WEBHOOK_URL に URL を入れて、secrets と deploy の手順を実行してください）'
  fi
  if [[ $DRY_RUN -eq 1 ]]; then
    changed 'シークレット ALERT_WEBHOOK_URL（保管）'
    return 0
  fi
  printf '%s' "$value" | node "$HELPERS_DIR/store.mjs" secret-set "$SECRETS_FILE" ALERT_WEBHOOK_URL >/dev/null || die 'シークレット ALERT_WEBHOOK_URL を保管できませんでした。'
  changed 'シークレット ALERT_WEBHOOK_URL（保管）'
}

step_secrets() {
  local entry name kind status public_jwks

  guard_stable_secrets

  for entry in "${GENERATED_SECRETS[@]}"; do
    name="${entry%%:*}"
    kind="${entry#*:}"
    if secret_from_env "$name"; then continue; fi
    if secret_has "$name"; then
      kept "シークレット $name"
    elif [[ $DRY_RUN -eq 1 ]]; then
      changed "シークレット $name（生成）"
    else
      status="$(node "$HELPERS_DIR/store.mjs" secret-ensure "$SECRETS_FILE" "$name" "$kind")" || die "シークレット $name を作れませんでした。"
      if [[ "$status" == created ]]; then changed "シークレット $name（生成）"; else kept "シークレット $name"; fi
    fi
  done

  # Turnstile のシークレットは、turnstile の手順でウィジェットから受け取ります。
  if secret_from_env TURNSTILE_SECRET; then
    :
  elif secret_has TURNSTILE_SECRET; then
    kept 'シークレット TURNSTILE_SECRET'
  elif [[ $DRY_RUN -eq 1 ]]; then
    changed 'シークレット TURNSTILE_SECRET（Turnstile ウィジェットから受け取って保管）'
  else
    die 'シークレット TURNSTILE_SECRET が、保管ファイルにありません。' \
      "先に、次のコマンドで Turnstile ウィジェットを用意してください: $SETUP_COMMAND --step turnstile" \
      'ウィジェットがすでにあるときは、ダッシュボードで確かめたシークレットを環境変数 RAG_SECRET_TURNSTILE_SECRET に入れて、もう一度実行してください。'
  fi

  ensure_webhook_secret

  # 署名鍵の公開鍵を、API Worker の設定に渡します。公開鍵は秘密ではないので、production.env に書きます。
  if secret_has OIDC_SIGNING_JWKS; then
    public_jwks="$(node "$HELPERS_DIR/store.mjs" public-jwks "$SECRETS_FILE")" || die '署名鍵から公開鍵を取り出せませんでした。'
    if [[ "$(setting RAG_AUTH_JWKS)" == "$public_jwks" ]]; then
      kept '署名鍵の公開鍵（production.env の RAG_AUTH_JWKS）'
    else
      save_setting RAG_AUTH_JWKS "$public_jwks"
      changed '署名鍵の公開鍵（production.env の RAG_AUTH_JWKS に書き込み）'
    fi
  else
    changed '署名鍵の公開鍵（署名鍵を作ったあとに、production.env の RAG_AUTH_JWKS に書き込み）'
  fi

  if [[ $DRY_RUN -eq 0 ]]; then
    chmod 700 "$STATE_DIR"
    chmod 600 "$SECRETS_FILE"
    note "シークレットの保管ファイル: $SECRETS_FILE"
    note '構築が済んだら、このファイルをパスワード管理ツールに移してください。なくしたときに起きることは、最後のまとめに書きます。'
  fi
}

# ------------------------------------------------------------
# alert-email: 監視の通知メールを送れるようにする（メールを使うときだけ）
# ------------------------------------------------------------

# ensure_sending_domain <ドメイン>
#   送信元のドメインが Email Service（Email Sending）に登録されていなければ、登録して、送信に使う DNS レコードを足します。
#   登録できなかったときは、0 以外を返します。
#   一覧の項目は、name（ドメイン）、tag（ID）、enabled（送信できるか）を持ちます。
#   出典: https://developers.cloudflare.com/api/resources/email_sending/subresources/subdomains/methods/list/
ensure_sending_domain() {
  local domain="$1" domains='[]' found tag
  if can_lookup; then
    cf_read email-sending subdomains list --zone "$(zone_ref)" || return 1
    domains="$(json_query "$CF_OUT" 'rows')"
  fi
  found="$(json_query "$domains" "d.find(row => row.name === $(js_string "$domain"))")"
  if [[ -n "$found" ]] && json_true "$found" 'd.enabled !== false'; then
    kept "メールの送信元のドメイン（$domain）"
    return 0
  fi

  # 送信を止めてあるドメインは、同じコマンドで送信できる状態に戻ります。
  cf_try_change email-sending subdomains create --zone "$(zone_ref)" --name "$domain" || return 1
  changed "メールの送信元のドメイン（$domain を Email Service に登録）"
  if [[ $DRY_RUN -eq 1 ]]; then
    note "--dry-run なので実行しません: cf email-sending subdomains dns fix <登録したドメインの ID> --zone $(zone_ref)"
    return 0
  fi
  tag="$(json_query "$CF_OUT" '(d && d.result && d.success !== undefined ? d.result : d)?.tag ?? ""')"
  if [[ -z "$tag" ]]; then
    CF_ERR='Cloudflare の応答から、登録したドメインの ID を読めませんでした。'
    return 1
  fi
  # 送信に使う DNS レコード（cf-bounce の MX と SPF、DKIM、DMARC）のうち、足りないものを足します。
  # ほかのメールサービスの MX レコードなどが同じ名前にあると、Cloudflare はこの操作を断ります。
  cf_try_change email-sending subdomains dns fix "$tag" --zone "$(zone_ref)" || return 1
  changed "メールの送信に使う DNS レコード（$domain）"
}

step_alert_email() {
  if [[ -z "$ALERT_EMAIL_TO" || -z "$ALERT_EMAIL_FROM" ]]; then
    note 'メールでの通知は使いません（RAG_ALERT_EMAIL_TO と RAG_ALERT_EMAIL_FROM が空です）。'
    note '監視の通知は、Webhook を設定していれば Webhook に送られます。設定していなければ、ログにだけ残ります。'
    return 0
  fi
  resolve_zone_id

  local domain="${ALERT_EMAIL_FROM##*@}"
  note "Monitor Worker が異常を見つけたときに、$ALERT_EMAIL_FROM から $ALERT_EMAIL_TO へメールを送れるようにします。"
  note 'メールの送信には、Cloudflare Email Service（Email Sending。ベータ版）を使います。'

  if manual_is_done alert-email; then
    kept "メールの送信元のドメイン（$domain。ダッシュボードで登録したと記録されています）"
  elif ! ensure_sending_domain "$domain"; then
    if [[ -n "$CF_ERR" ]]; then indent_text "$CF_ERR" >&2; fi
    manual_step alert-email later '' '監視の通知メールの送信元のドメインを、ダッシュボードで登録する' \
      "Monitor Worker が、$ALERT_EMAIL_FROM を送信元にしてメールを送れるようにします。
送信元のアドレスは、Email Service に登録したドメインのアドレスでなければなりません。" \
      "スクリプトは cf email-sending subdomains で $domain を登録しようとしましたが、Cloudflare が受け付けませんでした（上のエラー）。
$domain がゾーン $ZONE のドメインでないときと、同じ名前にほかのメールサービスの DNS レコードがあるときは、登録できません。" \
      'Cloudflare のダッシュボード: https://dash.cloudflare.com/
  メニューの Compute > Email Service を開きます。
  説明: https://developers.cloudflare.com/email-service/configuration/domains/' \
      "1. Compute > Email Service > Email Sending を開き、Onboard Domain を選びます。
2. $domain を選び、画面の指示に従って DNS レコードを足します。
3. ほかのメールサービスの MX レコードがあって登録できないときは、上の説明のページに従ってレコードを整理します。" \
      'スクリプトからは確かめられません。登録を済ませたことを、スクリプトに伝えてください。'
  fi

  # 宛先のアドレスが確認済みかどうかを調べます。Workers Paid では確認済みでない宛先にも送れるので、結果は知らせるだけにします。
  # 料金の出典: https://developers.cloudflare.com/email-service/platform/pricing/
  if can_lookup && cf_read email-routing addresses list --verified true; then
    if json_true "$CF_OUT" "rows.some(row => row.email === $(js_string "$ALERT_EMAIL_TO"))"; then
      note "宛先のアドレス $ALERT_EMAIL_TO は、確認済みです。"
    else
      note "宛先のアドレス $ALERT_EMAIL_TO は、確認済みのアドレスの一覧に見つかりませんでした。Workers Paid では、確認済みでない宛先にも送れます。"
    fi
  else
    note '宛先のアドレスが確認済みかどうかは、確かめられませんでした。Workers Paid では、確認済みでない宛先にも送れます。'
  fi
}
