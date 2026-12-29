#!/usr/bin/env bash
# shellcheck shell=bash
#
# シークレットを用意する手順と、通知メールを送れるようにする手順です。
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

  {
    printf '\n手作業が必要です: シークレットの保管ファイルを戻す\n'
    printf '次のシークレットは、Worker %s には設定されていますが、手元の保管ファイルにはありません。\n' "$AUTH_WORKER"
    printf '  %s\n' "${lost[@]}"
    printf 'このまま進めると新しい値が作られ、Worker のシークレットが置き換わります。\n'
    printf '  OIDC_SIGNING_JWKS を置き換えると、発行済みのアクセストークンと ID トークンが、検証を通らなくなります。\n'
    printf '  PSEUDONYM_KEY を置き換えると、監査記録の利用者の仮名が変わり、過去の記録と突き合わせられなくなります。\n'
    printf '  利用者ごとの利用量も、新しい仮名で数え直されます。\n'
    printf '控えておいた secrets.json を、次の場所に戻してください。\n'
    printf '  %s\n' "$SECRETS_FILE"
  } >&2
  if [[ $INTERACTIVE -eq 1 && $DRY_RUN -eq 0 ]]; then
    ask '戻したら Enter キーを押してください。控えがなく、新しい値に置き換えてよいときは new、ここで止めるときは s と入力してください'
    case "$REPLY_TEXT" in
      new) return 0 ;;
      s | S) ;;
      *)
        guard_stable_secrets
        return
        ;;
    esac
  fi
  MANUAL_ITEMS+=("secrets-restore|シークレットの保管ファイルを戻す")
  {
    printf '\n手作業が残っているので、ここで止まります。戻したら、次のコマンドで続きから実行してください。\n'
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
    note 'Monitor Worker が異常を見つけたときに通知を送る、Webhook の URL を決めます。'
    note 'メールで受け取るときは、あとの alert-email の手順で宛先を決めます。両方を使うこともできます。'
    note 'Slack で受け取るときは、次の操作で URL を作れます。'
    note '  1. https://api.slack.com/apps を開き、Create New App でアプリを作ります。'
    note '  2. アプリの設定の Incoming Webhooks で、Activate Incoming Webhooks を on にします。'
    note '  3. Add New Webhook to Workspace を選び、通知を受け取るチャンネルを選んで許可します。'
    note '  4. https://hooks.slack.com/services/ で始まる Webhook URL をコピーします。'
    note '  詳しい手順: https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/'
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
    note '構築が済んだら、このファイルをパスワード管理ツールなどに控えてください。なくしたときに起きることは、最後のまとめに書きます。'
  fi
}

# ------------------------------------------------------------
# alert-email: 監視の通知メールを送れるようにする（メールを使うときだけ）
# ------------------------------------------------------------

valid_email() {
  [[ "$1" =~ ^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$ ]]
}

# 通知をメールで受け取るかどうかと、宛先と送信元を尋ねます。使わないという答えは記録し、次の実行では尋ねません。
ask_alert_email() {
  local to from="rag-monitor@$ZONE"
  note 'Monitor Worker が異常を見つけたときの通知を、メールでも受け取れます。'
  while true; do
    ask '通知を受け取るメールアドレス（使わないときは、何も入力せずに Enter キーを押してください）'
    if [[ -z "$REPLY_TEXT" ]] || valid_email "$REPLY_TEXT"; then break; fi
    note 'メールアドレスを入力してください。'
  done
  if [[ -z "$REPLY_TEXT" ]]; then
    state_set choice.alertEmail off
    return 0
  fi
  to="$REPLY_TEXT"
  note "送信元のアドレスを決めます。このあとで、送信元のドメインをスクリプトが Cloudflare Email Service に登録し、必要な DNS レコードを足します。"
  note "ほかのサービスからも $ZONE のアドレスでメールを送っているときは、mail.$ZONE のように、別のサブドメインのアドレスにしてください。"
  note 'DMARC のレコード（_dmarc）がまだないドメインには、認証に失敗したメールを拒否する設定が足されるためです。'
  note '  出典: https://developers.cloudflare.com/email-service/configuration/domains/'
  while true; do
    ask '送信元のアドレス' "$from"
    if valid_email "$REPLY_TEXT" && domain_in_zone "${REPLY_TEXT##*@}"; then break; fi
    note "$ZONE か、そのサブドメインのアドレスを入力してください。"
  done
  save_setting RAG_ALERT_EMAIL_TO "$to"
  save_setting RAG_ALERT_EMAIL_FROM "$REPLY_TEXT"
  load_stack
}

domain_in_zone() {
  [[ "$1" == "$ZONE" || "$1" == *".$ZONE" ]]
}

# sending_domain_is_ready: 送信元のドメインが、Email Service に登録されているかどうかを返します。
SENDING_DOMAIN=''
sending_domain_is_ready() {
  cf_read email-sending subdomains list --zone "$(zone_ref)" || return 1
  json_true "$CF_OUT" "rows.some(row => row.name === $(js_string "$SENDING_DOMAIN") && row.enabled !== false)"
}

# 送信元のドメインを Email Service に登録します。できなければ 0 以外を返します。
register_sending_domain() {
  if can_lookup && sending_domain_is_ready; then
    kept "通知メールの送信元のドメイン $SENDING_DOMAIN"
    return 0
  fi
  domain_in_zone "$SENDING_DOMAIN" || return 1
  if ! cf_try_change email-sending subdomains create --zone "$(zone_ref)" --name "$SENDING_DOMAIN"; then
    show_cf_failure email-sending subdomains create --zone "$(zone_ref)" --name "$SENDING_DOMAIN"
    return 1
  fi
  changed "通知メールの送信元のドメイン $SENDING_DOMAIN（Email Service に登録）"
  note 'DNS レコードが反映されるまで、通常は 5 分から 15 分、長いときは 24 時間かかります。それまでは、通知メールを送れないことがあります。'
}

# 宛先のアドレスを、確認済みにするためのメールを送ります。確認しなくても通知は送れるので、失敗しても止まりません。
register_destination() {
  can_lookup || return 0
  if ! cf_read email-routing addresses list --per-page 50; then
    note '宛先のアドレスが確認済みかどうかは、確かめられませんでした。確認済みでなくても、Workers Paid では通知を送れます。'
    return 0
  fi
  local found
  found="$(json_query "$CF_OUT" "rows.find(row => row.email === $(js_string "$ALERT_EMAIL_TO"))")"
  if [[ -n "$found" ]] && json_true "$found" 'd.verified'; then
    kept "通知メールの宛先 $ALERT_EMAIL_TO（確認済み）"
    return 0
  fi
  if [[ -z "$found" ]] && cf_try_change email-routing addresses create --email "$ALERT_EMAIL_TO"; then
    changed "通知メールの宛先 $ALERT_EMAIL_TO（確認のメールを送信）"
  fi
  note "$ALERT_EMAIL_TO に届いた確認のメールで「Verify email address」を選ぶと、確認済みになります。この操作は、省いてもかまいません。"
  note '確認済みの宛先への送信は無料です。確認済みでない宛先へは、月 3,000 通までが Workers Paid の料金に含まれ、超えると 1,000 通ごとに 0.35 USD かかります。'
  note '  料金の出典: https://developers.cloudflare.com/email-service/platform/pricing/'
}

step_alert_email() {
  if [[ -z "$ALERT_EMAIL_TO$ALERT_EMAIL_FROM" && $INTERACTIVE -eq 1 && $DRY_RUN -eq 0 && "$(state_get choice.alertEmail)" != off ]]; then ask_alert_email; fi
  if [[ -z "$ALERT_EMAIL_TO" || -z "$ALERT_EMAIL_FROM" ]]; then
    note 'メールでの通知は使いません（RAG_ALERT_EMAIL_TO と RAG_ALERT_EMAIL_FROM が空です）。'
    note '監視の通知は、Webhook を設定していれば Webhook に送られます。設定していなければ、ログにだけ残ります。'
    note "メールを使うときは、$ENV_FILE に 2 つのアドレスを書いてから、もう一度実行してください。"
    return 0
  fi

  resolve_zone_id
  SENDING_DOMAIN="${ALERT_EMAIL_FROM##*@}"
  if ! manual_is_done alert-email && ! register_sending_domain; then
    manual_step alert-email later '?sending_domain_is_ready' '監視の通知メールの送信元を登録する' \
      "Monitor Worker が異常を見つけたときに、$ALERT_EMAIL_FROM から $ALERT_EMAIL_TO へメールを送れるようにします。
Worker からのメールの送信には、Cloudflare Email Service（Email Sending）を使います。" \
      "スクリプトは、送信元のドメイン $SENDING_DOMAIN を cf コマンドで登録できませんでした。
ゾーン $ZONE の外のドメインか、Cloudflare が受け付けなかった（上のエラー）ためです。" \
      'https://dash.cloudflare.com/?to=/:account/email-service/sending' \
      "1. 上のページで Onboard Domain を選びます。
2. $SENDING_DOMAIN を選び、画面の案内に従って DNS レコードを足します。
  詳しい手順: https://developers.cloudflare.com/email-service/configuration/domains/" \
      'スクリプトが cf email-sending subdomains list で、登録を確かめます。ゾーンの外のドメインは確かめられません。'
  fi
  register_destination
  note '2 つのアドレスは、このあとの deploy の手順で Monitor Worker に反映されます。'
}
