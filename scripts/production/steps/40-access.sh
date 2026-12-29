#!/usr/bin/env bash
# shellcheck shell=bash
#
# 認可サーバーにクライアントと利用者を登録する手順と、WAF のルールを置く手順です。
# どちらも、Worker をデプロイする前に行います。公開した時点で、登録とルールがそろっているようにするためです。
# setup.sh と destroy.sh が読み込みます。単体では実行しません。

# ------------------------------------------------------------
# 入力が足りないときの案内
# ------------------------------------------------------------

# pending_input <ID> <見出し> <案内の行>...
#   行うと決めた登録が、入力が足りないために行えなかったときに、残っている作業として記録します。先へは進みます。
pending_input() {
  local id="$1" title="$2" line
  shift 2
  say ''
  say "あとで行う作業: $title"
  for line in "$@"; do note "$line"; done
  MANUAL_ITEMS+=("$id|$title")
}

# ------------------------------------------------------------
# register: クライアントと最初の利用者を登録する
# ------------------------------------------------------------

# 認可サーバーの D1 の ID を、AUTH_DB_ID に入れます。分からなければ空です。
AUTH_DB_ID=''
find_auth_db() {
  AUTH_DB_ID="$(known_id d1.auth lookup_d1_id "$AUTH_DB")"
}

# run_register: 環境変数 REG_* から依頼を組み立てて、register.mjs を実行します。結果は REGISTER_RESULT に入ります。
#   パスワードは、環境変数で渡します。コマンドの引数とファイルには出しません。
REGISTER_RESULT=''
run_register() {
  local status=0
  REGISTER_RESULT="$(
    REG_DRY_RUN="$DRY_RUN" REG_SECRETS_FILE="$SECRETS_FILE" REG_PROVIDER_DIR="$WORKERS_DIR/auth/src/oidc-provider" \
      REG_CF_BIN="$CF_BIN" REG_CF_CWD="$REPO_ROOT" REG_DATABASE_ID="$AUTH_DB_ID" \
      node -e '
const env = process.env
const list = text => (text ?? "").split(",").map(item => item.trim()).filter(Boolean)
const request = {
  dryRun: env.REG_DRY_RUN === "1",
  secretsFile: env.REG_SECRETS_FILE,
  providerDir: env.REG_PROVIDER_DIR,
  cf: { bin: env.REG_CF_BIN, cwd: env.REG_CF_CWD, databaseId: env.REG_DATABASE_ID },
  known: JSON.parse(env.REG_KNOWN || "{}"),
}
if (env.REG_APP_ID) request.app = { clientId: env.REG_APP_ID, clientName: env.REG_APP_NAME, redirectUris: list(env.REG_APP_REDIRECT_URIS), certificateFile: env.REG_APP_CERTIFICATE || undefined }
if (env.REG_ADMIN_ID) request.admin = { clientId: env.REG_ADMIN_ID, clientName: env.REG_ADMIN_NAME, certificateFile: env.REG_ADMIN_CERTIFICATE }
if (env.REG_MONITOR_ID) request.monitor = { clientId: env.REG_MONITOR_ID, clientName: env.REG_MONITOR_NAME, secretName: "PROBE_CLIENT_SECRET" }
if (env.REG_USER_ID) {
  request.user = { sub: env.REG_USER_ID, email: env.REG_USER_EMAIL || "", email_verified: Boolean(env.REG_USER_EMAIL), password: env.REG_USER_PASSWORD, reset: env.REG_USER_RESET === "1" }
}
process.stdout.write(JSON.stringify(request))' |
      node --experimental-transform-types --disable-warning=ExperimentalWarning \
        --import "$HELPERS_DIR/ts-resolve.mjs" "$HELPERS_DIR/register.mjs"
  )" || status=$?
  if [[ $status -ne 0 ]]; then
    die '認可サーバーへの登録に失敗しました。' \
      '上のエラーを確かめてください。D1 のテーブルがまだないときは、先に d1 の手順を実行します。' \
      "  $SETUP_COMMAND --step d1"
  fi
}

# 登録の結果を表示し、クライアントの内容のハッシュを記録します。次の実行で、同じ内容なら書き込まないようにするためです。
report_clients() {
  local count index client_id action fingerprint
  count="$(json_query "$REGISTER_RESULT" 'd.clients.length')"
  for ((index = 0; index < count; index++)); do
    json_assign "$REGISTER_RESULT" client_id="d.clients[$index].clientId" action="d.clients[$index].action" fingerprint="d.clients[$index].fingerprint"
    # --dry-run では D1 に問い合わせないので、前回に登録した内容のハッシュと比べます。
    if [[ "$action" == planned && "$(state_get "client.$client_id")" == "$fingerprint" ]]; then action=unchanged; fi
    case "$action" in
      unchanged) kept "クライアント $client_id" ;;
      updated) changed "クライアント $client_id（登録の内容を更新）" ;;
      *) changed "クライアント $client_id（登録）" ;;
    esac
    if [[ "$action" != planned && "$action" != unchanged ]]; then state_set "client.$client_id" "$fingerprint"; fi
  done
}

# known_clients <クライアント ID>...: 前回に登録した内容のハッシュを、JSON にして出力します。
known_clients() {
  local id value json='{}'
  for id in "$@"; do
    value="$(state_get "client.$id")"
    if [[ -n "$value" ]]; then
      json="$(json_query "$json" "({ ...d, [$(js_string "$id")]: $(js_string "$value") })")"
    fi
  done
  printf '%s' "$json"
}

valid_redirect_uris() {
  local uri
  local -a uris=()
  IFS=',' read -r -a uris <<<"$1"
  [[ ${#uris[@]} -gt 0 ]] || return 1
  for uri in "${uris[@]}"; do
    uri="$(trim "$uri")"
    # https の URL、手元の開発用の http://localhost と http://127.0.0.1、アプリ専用のスキーム（com.example.app:/callback など）を受け付けます。
    if [[ "$uri" =~ ^https://[^[:space:]]+$ ]] || [[ "$uri" =~ ^http://(localhost|127\.0\.0\.1)(:[0-9]+)?(/[^[:space:]]*)?$ ]]; then continue; fi
    if [[ "$uri" =~ ^[a-z][a-z0-9+.-]*:/[^[:space:]]*$ ]] && [[ "$uri" != http:* ]]; then continue; fi
    return 1
  done
  return 0
}

# ブラウザーで動くアプリから直接呼ぶかどうかを尋ね、呼ぶときは、アプリのオリジンを RAG_CORS_ORIGINS に書きます。
ask_cors_origins() {
  local origins
  origins="$(node -e '
const origins = process.argv[1].split(",").map(uri => uri.trim()).filter(uri => /^https?:/.test(uri)).map(uri => new URL(uri).origin)
process.stdout.write([...new Set(origins)].join(","))' "$1")"
  [[ -n "$origins" ]] || return 0
  note 'ブラウザーの中の JavaScript から認可サーバーと API を呼ぶアプリでは、アプリのオリジンからの呼び出しを許可します。'
  note 'アプリのサーバーが代わりに呼ぶときは、許可は要りません。'
  if ask_yes_no "$origins からの呼び出しを許可しますか"; then save_setting RAG_CORS_ORIGINS "$origins"; fi
}

# 最初の利用者のパスワードを USER_PASSWORD に入れます。決まらなければ空のままにします。
USER_PASSWORD=''
PASSWORD_MIN_LENGTH=12
read_user_password() {
  USER_PASSWORD="${RAG_FIRST_USER_PASSWORD:-}"
  if [[ -n "$USER_PASSWORD" ]]; then
    if [[ ${#USER_PASSWORD} -lt $PASSWORD_MIN_LENGTH ]]; then
      die "RAG_FIRST_USER_PASSWORD が短すぎます。${PASSWORD_MIN_LENGTH} 文字以上にしてください。"
    fi
    return 0
  fi
  [[ $INTERACTIVE -eq 1 ]] || return 0
  local first
  note "パスワードは ${PASSWORD_MIN_LENGTH} 文字以上にします。入力した文字は、画面に表示されません。"
  while true; do
    ask_hidden 'パスワード'
    first="$REPLY_TEXT"
    if [[ ${#first} -lt $PASSWORD_MIN_LENGTH ]]; then
      note "${PASSWORD_MIN_LENGTH} 文字以上で入力してください。"
      continue
    fi
    ask_hidden 'パスワード（確認のため、もう一度）'
    if [[ "$REPLY_TEXT" == "$first" ]]; then break; fi
    note '2 回の入力が違います。もう一度入力してください。'
  done
  USER_PASSWORD="$first"
}

step_register() {
  local app_id monitor_name uris user_id user_email reset=0
  app_id="${RAG_APP_CLIENT_ID:-$PREFIX-app}"

  find_auth_db
  if [[ -z "$AUTH_DB_ID" && $DRY_RUN -eq 0 ]]; then
    die "認可サーバーの D1 データベース $AUTH_DB が見つかりません。" "先に、次のコマンドでデータベースを作ってください: $SETUP_COMMAND --step d1"
  fi
  if [[ $DRY_RUN -eq 0 ]] && ! secret_has PROBE_CLIENT_SECRET; then
    die '定期試験のクライアントのシークレットが、まだありません。' "先に、次のコマンドでシークレットを用意してください: $SETUP_COMMAND --step secrets"
  fi

  # 1. 定期試験のクライアント。Monitor Worker が、トークンの発行から回答までを 15 分ごとに試すために使います。
  export REG_MONITOR_ID="$MONITOR_CLIENT_ID" REG_MONITOR_NAME="$PREFIX の定期試験"
  unset REG_APP_ID REG_APP_CERTIFICATE REG_ADMIN_ID REG_USER_ID

  # 2. アプリのクライアント。利用者がログインして質問するアプリです。
  uris="$(setting RAG_APP_REDIRECT_URIS)"
  if [[ -z "$uris" && $INTERACTIVE -eq 1 && $DRY_RUN -eq 0 ]]; then
    note '利用者がログインして質問するアプリを、認可サーバーに登録します。'
    note 'ログインのあとに認可サーバーが利用者を戻す、アプリの URL（リダイレクト URI）を決めます。'
    note '複数あるときは、コンマで区切ります。例: https://app.example.com/callback'
    while true; do
      ask 'アプリのリダイレクト URI（あとで登録するときは、何も入力せずに Enter キーを押してください）'
      if [[ -z "$REPLY_TEXT" ]] || valid_redirect_uris "$REPLY_TEXT"; then break; fi
      note 'https:// で始まる URL を入力してください。手元の開発用には http://localhost も使えます。'
    done
    if [[ -n "$REPLY_TEXT" ]]; then
      uris="$REPLY_TEXT"
      save_setting RAG_APP_REDIRECT_URIS "$uris"
      # 証明書を使うアプリでは、アプリのサーバーが認可サーバーと API を呼ぶので、ブラウザーからの呼び出しを許可するかどうかを尋ねません。
      if [[ "$APP_SENDER" != mtls && -z "$(setting RAG_CORS_ORIGINS)" ]]; then ask_cors_origins "$uris"; fi
    fi
  fi
  if [[ -n "$uris" ]]; then
    valid_redirect_uris "$uris" || die "RAG_APP_REDIRECT_URIS の値を、リダイレクト URI として読めません: $uris" \
      'https:// で始まる URL を、コンマで区切って書いてください。手元の開発用には http://localhost も使えます。'
  fi
  if [[ "$APP_SENDER" == mtls ]]; then
    # 登録にはクライアント証明書が要るので、証明書を発行する mtls の手順で登録します。
    note "アプリのクライアント $app_id は、クライアント証明書を発行する mtls の手順で登録します（RAG_APP_SENDER=mtls）。"
  elif [[ -n "$uris" ]]; then
    export REG_APP_ID="$app_id" REG_APP_NAME="$PREFIX のアプリ" REG_APP_REDIRECT_URIS="$uris"
  elif [[ $DRY_RUN -eq 1 ]]; then
    note 'RAG_APP_REDIRECT_URIS が設定されていないので、アプリのクライアントは登録の予定に入れません。'
  else
    # アプリを使わない構成（管理用のサーバーだけが質問する構成）もあるので、残っている作業にはしません。
    skipped 'アプリのクライアントの登録（リダイレクト URI が設定されていません）'
    note '利用者がログインして質問するアプリを使うときは、ログインのあとに利用者を戻すアプリの URL（リダイレクト URI）を決めます。'
    note "決まったら、$ENV_FILE に次の形で書きます。複数あるときは、コンマで区切ります。"
    note "  RAG_APP_REDIRECT_URIS='https://app.example.com/callback'"
    note 'ブラウザーで動くアプリから認可サーバーと API を直接呼ぶときは、アプリのオリジンも書きます。'
    note "  RAG_CORS_ORIGINS='https://app.example.com'"
    note '書いたら、次のコマンドを実行します。RAG_CORS_ORIGINS を変えたときは、deploy の手順も実行します。'
    note "  $SETUP_COMMAND --step register"
    if [[ "$MTLS" != on ]]; then
      attention '質問を送れるクライアントが、定期試験のクライアントのほかにありません。アプリのクライアントを登録するか、RAG_MTLS を on にして管理用のクライアントを用意してください。'
    fi
  fi

  # 3. 最初の利用者。ログインの画面では、利用者の ID とパスワードを入力します。
  user_id="$(setting RAG_FIRST_USER_ID)"
  user_email="$(setting RAG_FIRST_USER_EMAIL)"
  if [[ -z "$user_id" && $INTERACTIVE -eq 1 && $DRY_RUN -eq 0 ]]; then
    note 'ログインできる最初の利用者を登録します。ログインの画面では、ここで決める ID とパスワードを入力します。'
    # アプリを登録するなら、ログインする利用者が必要です。何も入力しなければ admin にします。
    local question='利用者の ID（あとで登録するときは、何も入力せずに Enter キーを押してください）' default_id=''
    if [[ -n "$uris" ]]; then question='利用者の ID' default_id=admin; fi
    while true; do
      ask "$question" "$default_id"
      if [[ -z "$REPLY_TEXT" || "$REPLY_TEXT" =~ ^[A-Za-z0-9._@+-]{3,64}$ ]]; then break; fi
      note '英字、数字、. _ @ + - を使って、3 文字から 64 文字で入力してください。'
    done
    if [[ -n "$REPLY_TEXT" ]]; then
      user_id="$REPLY_TEXT"
      save_setting RAG_FIRST_USER_ID "$user_id"
    fi
  fi
  if [[ -n "$user_id" ]]; then
    [[ "$user_id" =~ ^[A-Za-z0-9._@+-]{3,64}$ ]] || die "RAG_FIRST_USER_ID の値を使えません: $user_id" \
      '英字、数字、. _ @ + - を使って、3 文字から 64 文字にしてください。'
    if [[ "${RAG_RESET_FIRST_USER_PASSWORD:-}" == 1 ]]; then reset=1; fi
    if [[ $reset -eq 0 && -n "$AUTH_DB_ID" ]] && user_is_registered "$user_id"; then
      kept "利用者 $user_id（登録済みです。パスワードは変えません）"
    elif [[ $DRY_RUN -eq 1 ]]; then
      export REG_USER_ID="$user_id" REG_USER_EMAIL="$user_email" REG_USER_PASSWORD='dry-run' REG_USER_RESET="$reset"
    else
      read_user_password
      if [[ -n "$USER_PASSWORD" ]]; then
        export REG_USER_ID="$user_id" REG_USER_EMAIL="$user_email" REG_USER_PASSWORD="$USER_PASSWORD" REG_USER_RESET="$reset"
      else
        pending_input first-user '最初の利用者を登録する' \
          "利用者 $user_id を、認可サーバーに登録していません。パスワードが渡されていないためです。" \
          'パスワードは設定ファイルに書きません。次のように入力すると、シェルの履歴にも残りません。' \
          '  read -rs RAG_FIRST_USER_PASSWORD && export RAG_FIRST_USER_PASSWORD' \
          "  $SETUP_COMMAND --step register"
      fi
    fi
  elif [[ $DRY_RUN -eq 1 ]]; then
    note 'RAG_FIRST_USER_ID が設定されていないので、最初の利用者は登録の予定に入れません。'
  else
    skipped '最初の利用者の登録（利用者の ID が設定されていません）'
    note "ログインできる利用者を登録するときは、利用者の ID を $ENV_FILE に書き、パスワードを環境変数で渡して、次のコマンドを実行します。"
    note "  RAG_FIRST_USER_ID='利用者の ID'"
    note '  read -rs RAG_FIRST_USER_PASSWORD && export RAG_FIRST_USER_PASSWORD'
    note "  $SETUP_COMMAND --step register"
    if [[ -n "$uris" ]]; then
      attention 'アプリにログインできる利用者が、まだいません。RAG_FIRST_USER_ID を設定して、register の手順を実行してください。'
    fi
  fi

  export REG_KNOWN
  REG_KNOWN="$(known_clients "$MONITOR_CLIENT_ID" "$app_id")"
  run_register
  unset REG_USER_PASSWORD
  USER_PASSWORD=''
  report_clients

  case "$(json_query "$REGISTER_RESULT" 'd.user?.action')" in
    created) changed "利用者 $user_id（登録）" ;;
    updated) changed "利用者 $user_id（パスワードを設定し直しました）" ;;
    planned) changed "利用者 $user_id（登録）" ;;
    kept) kept "利用者 $user_id（登録済みです。パスワードは変えません）" ;;
  esac

  if [[ -n "${REG_APP_ID:-}" ]]; then
    note "アプリのクライアント ID: $app_id（シークレットのない公開クライアントです。PKCE と DPoP を使います）"
    note "アプリがトークンを要求するときは、audience に $API_AUDIENCE を指定します。"
  fi
}

# 利用者が登録済みかどうかを、D1 に問い合わせます。問い合わせられないときは、登録されていないものとして扱います。
user_is_registered() {
  can_lookup || return 1
  local body
  body="$(node -e 'process.stdout.write(JSON.stringify({ sql: "SELECT id FROM users WHERE id = ?", params: [process.argv[1]] }))' "$1")"
  cf_read d1 query "$AUTH_DB_ID" --body "$body" || return 1
  json_true "$CF_OUT" '(Array.isArray(d) ? d : [d?.result ?? d]).flat().some(part => (part?.results ?? []).length > 0)'
}

# ------------------------------------------------------------
# waf と rate-limit: ゾーンに WAF のルールを置く
# ------------------------------------------------------------

CUSTOM_PHASE='http_request_firewall_custom'
RATE_LIMIT_PHASE='http_ratelimit'
# Free プランのゾーンに置ける数です。出典は helpers/rules.mjs の先頭にあります。
FREE_CUSTOM_RULES=5
FREE_RATE_LIMIT_RULES=1

# ゾーンの ID が分かっていれば、ZONE_ID に入れます。zone の手順を実行していないときのためです。
resolve_zone_id() {
  if [[ -z "$ZONE_ID" ]]; then ZONE_ID="$(state_get zone.id)"; fi
}

# entrypoint_ruleset <フェーズ>: ゾーンの、そのフェーズのルールセットを ENTRYPOINT_JSON に入れます。まだなければ null を入れます。
ENTRYPOINT_JSON='null'
entrypoint_ruleset() {
  local phase="$1"
  ENTRYPOINT_JSON='null'
  can_lookup || return 0
  if cf_read rulesets entrypoint get "$phase" --zone "$(zone_ref)"; then
    ENTRYPOINT_JSON="$(json_query "$CF_OUT" 'd && d.result && d.success !== undefined ? d.result : d')"
    if [[ -z "$ENTRYPOINT_JSON" ]]; then ENTRYPOINT_JSON='null'; fi
    return 0
  fi
  # まだルールがないゾーンでは、このコマンドは「見つからない」という失敗を返します。
  # ほかの理由の失敗と取り違えないように、ルールセットの一覧でも確かめます。
  local read_error="$CF_ERR"
  cf_must_read rulesets list --zone "$(zone_ref)" --per-page 50
  if json_true "$CF_OUT" "rows.some(row => row.phase === $(js_string "$phase") && row.kind === 'zone')"; then
    CF_ERR="$read_error"
    show_cf_failure rulesets entrypoint get "$phase" --zone "$(zone_ref)"
    die "ゾーン $ZONE のルールセット（$phase）を読めませんでした。" \
      'ルールセットはありますが、内容を取得できません。今のルールを消さないように、ここで止まります。'
  fi
}

# plan_rules <custom|ratelimit> <フェーズ>: 今のルールと比べた結果を RULES_PLAN に入れます。
RULES_PLAN=''
plan_rules() {
  entrypoint_ruleset "$2"
  RULES_PLAN="$(printf '{"stack":%s,"existing":%s}' "$STACK_JSON" "$ENTRYPOINT_JSON" | node "$HELPERS_DIR/rules.mjs" plan "$1")" ||
    die 'WAF のルールを組み立てられませんでした。'
}

# apply_rules <フェーズ> <ルールセットの名前>: RULES_PLAN のとおりに、ルールを足すか書き換えます。ほかのルールには触れません。
apply_rules() {
  local phase="$1" ruleset_name="$2" ruleset_id count index rule rule_id description body
  ruleset_id="$(json_query "$RULES_PLAN" 'd.rulesetId')"

  count="$(json_query "$RULES_PLAN" 'd.create.length')"
  if [[ "$count" != 0 && -z "$ruleset_id" ]]; then
    # このフェーズのルールセットがまだないので、ルールを入れたルールセットを作ります。
    body="$(json_query "$RULES_PLAN" "JSON.stringify({ name: $(js_string "$ruleset_name"), kind: 'zone', phase: $(js_string "$phase"), rules: d.create })")"
    cf_create ruleset "$ZONE/$phase" rulesets create --zone "$(zone_ref)" --body "$body"
    for ((index = 0; index < count; index++)); do
      record_made created rule "$ZONE/$(json_query "$RULES_PLAN" "d.create[$index].ref")"
      changed "ルール「$(json_query "$RULES_PLAN" "d.create[$index].description")」（作成）"
    done
  else
    for ((index = 0; index < count; index++)); do
      rule="$(json_query "$RULES_PLAN" "JSON.stringify(d.create[$index])")"
      description="$(json_query "$RULES_PLAN" "d.create[$index].description")"
      cf_create rule "$ZONE/$(json_query "$RULES_PLAN" "d.create[$index].ref")" rulesets rules create "$ruleset_id" --zone "$(zone_ref)" --body "$rule"
      changed "ルール「$description」（作成）"
    done
  fi

  count="$(json_query "$RULES_PLAN" 'd.update.length')"
  for ((index = 0; index < count; index++)); do
    rule="$(json_query "$RULES_PLAN" "JSON.stringify(d.update[$index].rule)")"
    rule_id="$(json_query "$RULES_PLAN" "d.update[$index].id")"
    description="$(json_query "$RULES_PLAN" "d.update[$index].rule.description")"
    record_made changed rule "$ZONE/$(json_query "$RULES_PLAN" "d.update[$index].rule.ref")" "$rule_id" \
      "$(json_query "$ENTRYPOINT_JSON" "JSON.stringify(d.rules.map(({ id, ref, description, expression, action, enabled, ratelimit, action_parameters }) => ({ id, ref, description, expression, action, enabled, ratelimit, action_parameters })).find(rule => rule.id === $(js_string "$rule_id")))")"
    cf_change rulesets rules update "$rule_id" --ruleset-id "$ruleset_id" --zone "$(zone_ref)" --body "$rule"
    changed "ルール「$description」（式を更新）"
  done

  count="$(json_query "$RULES_PLAN" 'd.unchanged.length')"
  while IFS= read -r rule; do record_made found rule "$ZONE/$rule"; done < <(json_query "$RULES_PLAN" 'd.unchanged.map(ref => `${ref}\n`).join("")')
  if [[ "$count" != 0 ]]; then kept "ルール ${count} 件（$(json_query "$RULES_PLAN" 'd.unchanged.join("、")')）"; fi
}

# 置いたルールを読み直して、足りないルールが残っていないことを確かめます。
confirm_rules() {
  local kind="$1" phase="$2"
  [[ $DRY_RUN -eq 0 ]] || return 0
  can_lookup || return 0
  plan_rules "$kind" "$phase"
  if ! json_true "$RULES_PLAN" 'd.create.length === 0 && d.update.length === 0'; then
    attention "ルールを送信しましたが、読み直した結果に反映されていないルールがあります。ダッシュボードの Security > WAF で、ゾーン $ZONE のルールを確かめてください。"
  fi
}

# この構成のカスタムルールを足しても、Free プランの上限に収まるかどうかを返します。
custom_rules_fit() {
  plan_rules custom "$CUSTOM_PHASE"
  json_true "$RULES_PLAN" "d.total <= $FREE_CUSTOM_RULES"
}

step_waf() {
  resolve_zone_id
  local total others
  plan_rules custom "$CUSTOM_PHASE"
  json_assign "$RULES_PLAN" total=d.total others=d.others

  if [[ "$total" -gt $FREE_CUSTOM_RULES && $INTERACTIVE -eq 1 && $DRY_RUN -eq 0 ]]; then
    manual_step waf-room blocking custom_rules_fit 'カスタムルールを置けるように、今のルールを整理する' \
      '認可サーバーと API に関係のないリクエストを、Worker に届く前に拒否するルールを置きます。' \
      "ゾーン $ZONE には、ほかのカスタムルールが ${others} 件あります。この構成のルールを足すと ${total} 件になります。
Free プランのゾーンに置けるカスタムルールは、${FREE_CUSTOM_RULES} 件までです（https://developers.cloudflare.com/waf/custom-rules/）。
今のルールを消してよいかどうかは、スクリプトでは決められません。" \
      'https://dash.cloudflare.com/?to=/:account/:zone/security/waf/custom-rules' \
      "1. 上のページで、今のカスタムルールを確かめます。
2. 使っていないルールを消して、この構成のルールが入る空きを作ります。
空きを作れないときは、ここで止めて、専用のドメインを RAG_ZONE に設定してから、はじめから実行してください。" \
      'スクリプトが、この構成のルールを足しても上限に収まることを確かめます。'
    json_assign "$RULES_PLAN" total=d.total others=d.others
  fi
  if [[ "$total" -gt $FREE_CUSTOM_RULES ]]; then
    die "ゾーン $ZONE には、ほかのカスタムルールが ${others} 件あります。この構成のルールを足すと ${total} 件になります。" \
      "Free プランのゾーンに置けるカスタムルールは、${FREE_CUSTOM_RULES} 件までです（https://developers.cloudflare.com/waf/custom-rules/）。" \
      '次のどれかを行ってから、もう一度実行してください。' \
      '  - 使っていないカスタムルールを、ダッシュボードの Security > WAF > Custom rules で消す' \
      '  - この構成のために、専用のゾーンを用意する' \
      '  - ゾーンのプランを上げる'
  fi

  apply_rules "$CUSTOM_PHASE" 'default'
  confirm_rules custom "$CUSTOM_PHASE"

  if [[ "$total" -ge $FREE_CUSTOM_RULES ]]; then
    attention "ゾーン $ZONE のカスタムルールが ${total} 件になり、Free プランの上限（${FREE_CUSTOM_RULES} 件）に達しています。障害のときに受付を止めるルールを足せません。"
  else
    note "カスタムルールは ${total} 件です。Free プランの上限は ${FREE_CUSTOM_RULES} 件なので、障害のときに受付を止めるルールを 1 件足せます。"
  fi
}

# この構成のレート制限ルールがあるか、置く空きがあるかを返します。
rate_limit_rule_fits() {
  plan_rules ratelimit "$RATE_LIMIT_PHASE"
  json_true "$RULES_PLAN" "d.create.length === 0 || d.others < $FREE_RATE_LIMIT_RULES"
}

step_rate_limit() {
  resolve_zone_id
  local others creates
  plan_rules ratelimit "$RATE_LIMIT_PHASE"
  json_assign "$RULES_PLAN" others=d.others creates=d.create.length

  if [[ "$creates" != 0 && "$others" -ge $FREE_RATE_LIMIT_RULES ]]; then
    manual_step rate-limit later rate_limit_rule_fits 'レート制限ルールを置けるように、今のルールを整理する' \
      "同じ IP アドレスからの大量のリクエストを、Worker に届く前に減らすルールを置きます。
対象は、この構成が応答するすべてのパス（認可サーバーのパスと /rag）です。合わせて 10 秒に 50 回を超えると、10 秒のあいだ拒否します。" \
      "ゾーン $ZONE には、すでに別のレート制限ルールが ${others} 件あります。
Free プランのゾーンに置けるレート制限ルールは ${FREE_RATE_LIMIT_RULES} 件までです（https://developers.cloudflare.com/waf/rate-limiting-rules/）。
今のルールを消してよいかどうかは、スクリプトでは決められません。" \
      'https://dash.cloudflare.com/?to=/:account/:zone/security/waf/rate-limiting-rules' \
      "1. 上のページで、今のレート制限ルールを確かめます。
2. 使っていないルールなら、消します。使っているルールなら、この構成のために専用のゾーンを用意するか、ゾーンのプランを上げます。
あとで整理したときは、次のコマンドでルールを置けます。
     $SETUP_COMMAND --step rate-limit" \
      'スクリプトが、ルールを置く空きがあることを確かめ、続けてルールを置きます。'
    if [[ "$MANUAL_RESULT" != done ]]; then return 0; fi
    plan_rules ratelimit "$RATE_LIMIT_PHASE"
  fi

  apply_rules "$RATE_LIMIT_PHASE" 'default'
  confirm_rules ratelimit "$RATE_LIMIT_PHASE"
  note 'このルールは、式にホスト名を書けません。同じゾーンにあるほかのサイトの同じパス（/login、/token、/rag など）にも適用されます。'
}
