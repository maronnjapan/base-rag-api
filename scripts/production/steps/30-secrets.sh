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

step_alert_email() {
  if [[ -z "$ALERT_EMAIL_TO" || -z "$ALERT_EMAIL_FROM" ]]; then
    note 'メールでの通知は使いません（RAG_ALERT_EMAIL_TO と RAG_ALERT_EMAIL_FROM が空です）。'
    note '監視の通知は、Webhook を設定していれば Webhook に送られます。設定していなければ、ログにだけ残ります。'
    return 0
  fi

  local domain="${ALERT_EMAIL_FROM##*@}"
  manual_step alert-email later '' '監視の通知メールを送れるようにする' \
    "Monitor Worker が異常を見つけたときに、$ALERT_EMAIL_TO へメールを送れるようにします。
Worker からのメールの送信には、Cloudflare Email Service（Email Sending。ベータ版）を使います。
Monitor Worker は、送信元を $ALERT_EMAIL_FROM、宛先を $ALERT_EMAIL_TO だけに限って送信します。" \
    '送信元のドメインの登録は、ダッシュボードの画面の指示に従って進める操作です。
宛先のアドレスの確認では、届いたメールの中のリンクを、受け取った本人が選びます。
どちらも、スクリプトが代わりに行うことはできません。' \
    'Cloudflare のダッシュボード: https://dash.cloudflare.com/
  メニューの Compute > Email Service を開きます。' \
    "1. 送信元のドメインを Email Service に登録します。
   Compute > Email Service を開き、$domain を登録します。画面の指示に従ってください。
   送信元のアドレスは、Email Service に登録したドメインのアドレスでなければなりません。
   詳しい手順: https://developers.cloudflare.com/email-service/configuration/send-bindings/
2. 宛先のアドレスを確認済みにします。この操作は、省いてもかまいません。
   確認済みの宛先への送信は、無料です。
   Workers Paid では、確認済みでない宛先にも送れます。月 3,000 通までは料金に含まれ、超えると 1,000 通ごとに 0.35 USD かかります。
   Compute > Email Service > Email Routing > Destination Addresses で、$ALERT_EMAIL_TO を追加します。
   届いたメールの「Verify email address」を選ぶと、確認済みになります。
   詳しい手順: https://developers.cloudflare.com/email-service/configuration/destination-addresses/
   料金: https://developers.cloudflare.com/email-service/platform/pricing/
3. production.env に 2 つのアドレスを書き、Monitor Worker をデプロイし直します。
   2 つのアドレスは、すでに設定されています。このあとの deploy の手順で、Monitor Worker に反映されます。
   あとでアドレスを変えたときは、次のコマンドを実行します。
     $SETUP_COMMAND --step deploy" \
    '送信元のドメインの登録は、スクリプトから確かめられません。済ませたことを、スクリプトに伝えてください。
1 と 2 が済む前にデプロイすると、Monitor Worker のデプロイか、メールの送信が失敗することがあります。'

  # 宛先のアドレスが確認済みかどうかを調べます。応答の形は確かめられていないので、分からないときは分からないと伝えます。
  if can_lookup && cf_read email-routing addresses list --verified true; then
    if json_true "$CF_OUT" "rows.some(row => row.email === $(js_string "$ALERT_EMAIL_TO"))"; then
      note "宛先のアドレス $ALERT_EMAIL_TO は、確認済みです。"
    else
      note "宛先のアドレス $ALERT_EMAIL_TO は、確認済みのアドレスの一覧に見つかりませんでした。"
    fi
  else
    note '宛先のアドレスが確認済みかどうかは、確かめられませんでした。'
  fi
}
