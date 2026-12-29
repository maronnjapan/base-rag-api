#!/usr/bin/env bash
# shellcheck shell=bash
#
# シークレットを用意する手順と、通知メールを送れるようにする手順です。
# setup.sh と destroy.sh が読み込みます。単体では実行しません。
#
# シークレットは 1 回だけ作るか受け取り、.production/secrets.json に保管します。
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

# api_key_status <名前>: REPLY_TEXT のキーで API を 1 回呼び、結果を API_KEY_STATUS に入れます。
#   accepted は受け付けられたこと、rejected はキーが誤っていること、unknown は確かめられなかったことを表します。
#   rejected になるのは、401 か 403 が返ったときだけです。接続できないときやほかの応答は、キーの誤りとは限らないためです。
#   呼び出すのは使えるモデルの一覧を返す API なので、判定や回答の生成は行われません。
API_KEY_STATUS=''
api_key_status() {
  local name="$1" header_file url
  # キーをコマンドの引数に出さないように、所有者だけが読めるファイルで curl に渡します。
  header_file="$(mktemp "$WORK_TMP/header.XXXXXX")"
  case "$name" in
    TYPESAFE_API_KEY)
      url='https://api.typesafe.ai/v1/models'
      printf 'Authorization: Bearer %s\n' "$REPLY_TEXT" >"$header_file"
      ;;
    ANTHROPIC_API_KEY)
      url='https://api.anthropic.com/v1/models'
      printf 'x-api-key: %s\nanthropic-version: 2023-06-01\n' "$REPLY_TEXT" >"$header_file"
      ;;
    *) die "確かめ方の分からない API キーです: $name" ;;
  esac
  http_call GET "$url" --header "@$header_file"
  rm -f "$header_file"
  HTTP_BODY=''
  case "$HTTP_STATUS" in
    200) API_KEY_STATUS=accepted ;;
    401 | 403) API_KEY_STATUS=rejected ;;
    *) API_KEY_STATUS=unknown ;;
  esac
}

# API キーの使いみちと、取得のしかたを表示します。
api_key_guide() {
  case "$1" in
    TYPESAFE_API_KEY)
      note 'TypeSafe AI の API キーを入力します。検索先の選択と、資料で答えられるかの判定に使うモデル（Jev）を呼び出すキーです。'
      note '開くページ: https://console.typesafe.ai/keys'
      note '  1. TypeSafe のコンソールにログインします。アカウントがないときは、ここで作ります。'
      note '  2. API キーのページで、キーを作ってコピーします。'
      ;;
    ANTHROPIC_API_KEY)
      note "Anthropic の API キーを入力します。回答の文を生成する Claude（$CLAUDE_MODEL）を呼び出すキーです。"
      note 'Claude を使わないときは、rag.config.ts の llm.mode を cloudflare に変えると、このキーは要らなくなります。'
      note '開くページ: https://platform.claude.com/keys/api-keys'
      note '  1. Claude Console にログインします。アカウントがないときは、ここで作ります。'
      note '  2. Create key を選び、名前を付けてキーを作ります。表示されたキーをコピーします。'
      note '  3. 次のページで、利用に使うクレジットの残高があることを確かめます。残高がないと、質問に回答できません。'
      note '     https://platform.claude.com/spending/billing'
      ;;
  esac
}

# ensure_api_key <名前>: API Worker がほかの会社の API を呼ぶためのキーを用意します。
#   環境変数、保管ファイルの順に探します。どちらにもなければ、端末では入力を求め、端末でなければ終了コード 2 で止まります。
#   新しく受け取ったキーは、API を呼んで、受け付けられることを確かめてから保管します。
ensure_api_key() {
  local name="$1" variable="RAG_SECRET_$1" status guided=0
  if [[ -z "${!variable:-}" ]] && secret_has "$name"; then
    kept "シークレット $name"
    return 0
  fi
  if [[ $DRY_RUN -eq 1 ]]; then
    changed "シークレット $name（受け取って保管）"
    return 0
  fi

  REPLY_TEXT="$(trim "${!variable:-}")"
  while true; do
    if [[ -n "$REPLY_TEXT" ]]; then
      api_key_status "$name"
      case "$API_KEY_STATUS" in
        accepted) break ;;
        unknown)
          attention "$name が使えるかどうかを、確かめられませんでした（応答の状態コードは $HTTP_STATUS）。このまま保管します。"
          break
          ;;
        *) problem "$name は受け付けられませんでした（応答の状態コードは $HTTP_STATUS）。" ;;
      esac
    fi
    if [[ $INTERACTIVE -ne 1 ]]; then stop_for_api_key "$name"; fi
    if [[ $guided -eq 0 ]]; then api_key_guide "$name"; fi
    guided=1
    ask_hidden "$name（入力した文字は表示されません）"
    REPLY_TEXT="$(trim "$REPLY_TEXT")"
  done
  status="$(printf '%s' "$REPLY_TEXT" | node "$HELPERS_DIR/store.mjs" secret-set "$SECRETS_FILE" "$name")" || die "シークレット $name を保管できませんでした。"
  REPLY_TEXT=''
  if [[ "$status" == kept ]]; then kept "シークレット $name"; else changed "シークレット $name（保管）"; fi
}

# 端末でない実行で API キーがないか、受け付けられないときに、渡し方を表示して、終了コード 2 で止まります。
stop_for_api_key() {
  {
    printf 'エラー: 使える API キーがありません: %s\n' "$1"
    api_key_guide "$1"
    printf '  キーは production.env に書かず、環境変数で渡してください。次のように入力すると、シェルの履歴にも残りません。\n'
    printf '    read -rs RAG_SECRET_%s && export RAG_SECRET_%s\n' "$1" "$1"
    printf '    %s --from secrets\n' "$SETUP_COMMAND"
  } >&2
  exit 2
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

  # API Worker が、判定と回答の生成のために呼び出す API のキーです。Anthropic のキーは、Claude を使う設定のときだけ用意します。
  ensure_api_key TYPESAFE_API_KEY
  if [[ -n "$CLAUDE_MODEL" ]]; then ensure_api_key ANTHROPIC_API_KEY; fi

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

# 通知メールの送信元のドメインと、Email Service での ID です。登録していないときと、送信を止めてあるときは、ID を空にします。
SENDING_DOMAIN=''
SENDING_DOMAIN_ID=''

# sending_dns_is_ready <JSON>: dns status か dns fix の応答から、送信に使う DNS レコードがそろっているかどうかを返します。
#   状態が ready か unlocked なら、必要なレコードがそろっています。
#   DMARC のレコードは、利用者が消したり変えたりしてよいと資料にあるので、問題が DMARC だけのときも、そろっているとみなします。
#   出典: https://developers.cloudflare.com/api/email-sending/subdomains/dns/methods/status/
#         https://developers.cloudflare.com/email-service/configuration/domains/
sending_dns_is_ready() {
  json_true "$1" "[d && d.result && d.success !== undefined ? d.result : d].some(dns => ['ready', 'unlocked'].includes(dns?.status) || (dns?.errors?.length > 0 && dns.errors.every(error => String(error.code).startsWith('dmarc.'))))"
}

# 送信元のドメインが Email Service に登録され、送信に使う DNS レコードがそろっているかどうかを返します。
#   一覧の項目は、name（ドメイン）、tag（ID）、enabled（送信できるか）を持ちます。
sending_domain_is_ready() {
  SENDING_DOMAIN_ID=''
  cf_read email-sending subdomains list --zone "$(zone_ref)" || return 1
  SENDING_DOMAIN_ID="$(json_query "$CF_OUT" "rows.find(row => row.name === $(js_string "$SENDING_DOMAIN") && row.enabled !== false)?.tag")"
  [[ -n "$SENDING_DOMAIN_ID" ]] || return 1
  cf_read email-sending subdomains dns status "$SENDING_DOMAIN_ID" --zone "$(zone_ref)" || return 1
  sending_dns_is_ready "$CF_OUT"
}

# 送信元のドメインの名前と、その下の名前の DNS レコードを DNS_RECORDS_JSON に入れます。読めなければ 0 以外を返します。
DNS_RECORDS_JSON='[]'
read_sending_dns_records() {
  cf_read dns records list --zone "$(zone_ref)" --name-endswith "$SENDING_DOMAIN" --per-page 1000 || return 1
  DNS_RECORDS_JSON="$(json_query "$CF_OUT" "JSON.stringify(rows.filter(row => row.name === $(js_string "$SENDING_DOMAIN") || row.name.endsWith($(js_string ".$SENDING_DOMAIN"))).map(({ id, type, name }) => ({ id, type, name })))")"
}

# 今ある DNS レコードを覚えておき、あとで増えたものを記録します。
#   送信の登録を取り消しても、DMARC のレコードは残ります。destroy.sh が、残ったものを消すために使います。
#   一覧を読めなくても、登録は続けます。どれが増えたかが分からないので、記録はしません。
DNS_RECORDS_BEFORE=''
remember_dns_records() {
  DNS_RECORDS_BEFORE=''
  if [[ $DRY_RUN -eq 1 ]] || ! can_lookup; then return 0; fi
  if read_sending_dns_records; then DNS_RECORDS_BEFORE="$DNS_RECORDS_JSON"; fi
}
record_dns_records() {
  local id label
  [[ $DRY_RUN -eq 0 ]] || return 0
  if [[ -z "$DNS_RECORDS_BEFORE" ]] || ! read_sending_dns_records; then
    note "$SENDING_DOMAIN の DNS レコードの一覧を読めなかったので、足したレコードを記録できませんでした。destroy.sh を使ったあとに、_dmarc.$SENDING_DOMAIN の TXT レコードが残ることがあります。"
    return 0
  fi
  while IFS=$'\t' read -r id label; do
    if [[ -n "$id" ]]; then record_made created dns "$ZONE/$label" "$id"; fi
  done < <(json_query "[$DNS_RECORDS_BEFORE,$DNS_RECORDS_JSON]" 'd[1].filter(row => !d[0].some(before => before.id === row.id)).map(row => `${row.id}\t${row.type} ${row.name} ${row.id}\n`).join("")')
}

# 送信元のドメインを Email Service に登録し、送信に使う DNS レコードを足します。できなければ 0 以外を返します。
register_sending_domain() {
  if can_lookup && sending_domain_is_ready; then
    record_made found sending-domain "$ZONE/$SENDING_DOMAIN" "$SENDING_DOMAIN_ID"
    kept "通知メールの送信元のドメイン $SENDING_DOMAIN"
    return 0
  fi
  domain_in_zone "$SENDING_DOMAIN" || return 1

  # DNS レコードは、登録するときと、足りないものを足すときに作られます。どれが増えたかを記録するために、今あるレコードを覚えておきます。
  remember_dns_records
  if [[ -n "$SENDING_DOMAIN_ID" ]]; then
    record_made found sending-domain "$ZONE/$SENDING_DOMAIN" "$SENDING_DOMAIN_ID"
  else
    # 送信を止めてあるドメインは、同じコマンドで、送信できる状態に戻ります。
    if ! cf_try_create sending-domain "$ZONE/$SENDING_DOMAIN" email-sending subdomains create --zone "$(zone_ref)" --name "$SENDING_DOMAIN"; then
      show_cf_failure email-sending subdomains create --zone "$(zone_ref)" --name "$SENDING_DOMAIN"
      return 1
    fi
    changed "通知メールの送信元のドメイン $SENDING_DOMAIN（Email Service に登録）"
    if [[ $DRY_RUN -eq 1 ]]; then
      note "--dry-run なので実行しません: cf email-sending subdomains dns fix <登録したドメインの ID> --zone $(zone_ref)"
      return 0
    fi
    SENDING_DOMAIN_ID="$(json_query "$CF_OUT" '(d && d.result && d.success !== undefined ? d.result : d)?.tag')"
    if [[ -z "$SENDING_DOMAIN_ID" ]]; then
      problem 'Cloudflare の応答から、登録したドメインの ID を読めませんでした。'
      return 1
    fi
    record_made created sending-domain "$ZONE/$SENDING_DOMAIN" "$SENDING_DOMAIN_ID"
  fi

  # 送信に使う DNS レコード（MX、SPF、DKIM、DMARC）のうち、足りないものを足します。
  # 送信に使う名前に、Cloudflare のものでない MX レコードなどがあると、Cloudflare はこの操作を断ります。
  if ! cf_try_change email-sending subdomains dns fix "$SENDING_DOMAIN_ID" --zone "$(zone_ref)"; then
    show_cf_failure email-sending subdomains dns fix "$SENDING_DOMAIN_ID" --zone "$(zone_ref)"
    record_dns_records
    return 1
  fi
  local dns="$CF_OUT"
  record_dns_records
  if [[ $DRY_RUN -eq 0 ]] && ! sending_dns_is_ready "$dns"; then
    problem "送信に使う DNS レコードが、まだそろっていません（$(json_query "$dns" "[d && d.result && d.success !== undefined ? d.result : d].map(dns => dns?.errors?.map(error => error.code).join('、') || dns?.status || '状態は不明')[0]")）。"
    return 1
  fi
  changed "通知メールの送信に使う DNS レコード（$SENDING_DOMAIN）"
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
  # 一覧には、確認済みの宛先だけが入ります。確認していない宛先は、別に問い合わせます。
  if [[ -z "$found" ]] && cf_read email-routing addresses list --per-page 50 --verified false; then
    found="$(json_query "$CF_OUT" "rows.find(row => row.email === $(js_string "$ALERT_EMAIL_TO"))")"
  fi
  if [[ -n "$found" ]]; then record_made found address "$ALERT_EMAIL_TO" "$(json_query "$found" 'd.id ?? d.tag')"; fi
  if [[ -n "$found" ]] && json_true "$found" 'd.verified'; then
    kept "通知メールの宛先 $ALERT_EMAIL_TO（確認済み）"
    return 0
  fi
  if [[ -z "$found" ]] && cf_try_create address "$ALERT_EMAIL_TO" email-routing addresses create --email "$ALERT_EMAIL_TO"; then
    if [[ $DRY_RUN -eq 0 ]]; then record_made created address "$ALERT_EMAIL_TO" "$(json_query "$CF_OUT" '(d && d.result && d.success !== undefined ? d.result : d)?.id')"; fi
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
      "スクリプトは、送信元のドメイン $SENDING_DOMAIN と、送信に使う DNS レコードを、cf コマンドで登録できませんでした。
$SENDING_DOMAIN がゾーン $ZONE の外のドメインのときは、登録できません。
送信に使う名前（cf-bounce.$SENDING_DOMAIN など）に、Cloudflare のものでない MX レコードや、重複した SPF、DKIM、DMARC のレコードがあるときも、登録できません。" \
      'https://dash.cloudflare.com/?to=/:account/email-service/sending' \
      "1. 上のページで Onboard Domain を選びます。
2. $SENDING_DOMAIN を選び、画面の案内に従って DNS レコードを足します。
3. 送信に使う名前にほかのレコードがあって登録できないときは、次のページで名前を確かめて、そのレコードを整理します。
   $SENDING_DOMAIN で受信に使っている MX レコードは、送信には使わないので、消さないでください。
  詳しい手順: https://developers.cloudflare.com/email-service/configuration/domains/" \
      'スクリプトが cf email-sending subdomains で、登録と DNS レコードを確かめます。ゾーンの外のドメインは確かめられません。'
  fi
  register_destination
  note '2 つのアドレスは、このあとの deploy の手順で Monitor Worker に反映されます。'
}
