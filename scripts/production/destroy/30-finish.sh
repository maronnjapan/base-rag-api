# shellcheck shell=bash
#
# Cloudflare のリソースを消したあとの手順です。手作業の案内、サインアウト、手元のファイルの削除、結果のまとめを行います。
# destroy.sh が読み込みます。単体では実行しません。

# ------------------------------------------------------------
# 手元で消すもの（plan の手順で表示し、local と tools の手順で消します）
# ------------------------------------------------------------

LOCAL_PLAN_FILE=''
# setup.sh が作ったのかを決められないファイルの扱いです。ask（聞く）、delete（消す）、keep（残す）のどれかです。
LOCAL_UNRECORDED=ask
# setup.sh が Homebrew で入れたコマンドです。
declare -a BREW_TOOLS=()

make_local_plan() {
  LOCAL_PLAN_FILE="$WORK_TMP/local-plan.json"
  plan_request | node "$HELPERS_DIR/local-files.mjs" plan "$LOCAL_PLAN_FILE" || die '手元で消すファイルを調べられませんでした。'
}

local_lines() { node "$HELPERS_DIR/local-files.mjs" show "$LOCAL_PLAN_FILE" "$1"; }

# 手元のファイルのうち、setup.sh が作ったのかを決められないものを、消すかどうか聞きます。
decide_local() {
  local -a lines=()
  local line
  mapfile -t lines < <(local_lines ask)
  [[ ${#lines[@]} -gt 0 ]] || return 0
  print_plan '手元のファイルのうち、setup.sh が作ったのかを決められないもの' "${lines[@]}"
  if [[ $INTERACTIVE -eq 1 && $DRY_RUN -eq 0 ]]; then
    note 'このフォルダーで、setup.sh を使うほかの用途に使っていなければ、消してもかまいません。'
    if ask_yes_no 'これらを消しますか'; then LOCAL_UNRECORDED=delete; else LOCAL_UNRECORDED=keep; fi
  else
    LOCAL_UNRECORDED=keep
    note '決められないので、残します。消してよいときは、--include-unrecorded を付けて実行するか、端末から実行して質問に答えてください。'
  fi
  make_local_plan
}

show_local_plan() {
  will_run local || return 0
  local -a lines=()
  if [[ $INCLUDE_UNRECORDED -eq 1 ]]; then LOCAL_UNRECORDED=delete; fi
  make_local_plan
  decide_local
  mapfile -t lines < <(local_lines delete)
  print_plan '手元から消すもの' "${lines[@]}"
  mapfile -t lines < <(local_lines revert)
  print_plan '手元のファイルで、setup.sh が書いた内容だけを戻すもの' "${lines[@]}"
  mapfile -t lines < <(local_lines keep)
  print_plan '手元に残すもの' "${lines[@]}"
}

show_brew_plan() {
  will_run tools || return 0
  local tool
  BREW_TOOLS=("${INSTALLED_TOOLS[@]}")
  if [[ -f "$STATE_FILE" ]]; then
    while IFS= read -r -d '' tool && IFS= read -r -d '' _ && IFS= read -r -d '' _; do
      if ! in_list "$tool" "${BREW_TOOLS[@]}"; then BREW_TOOLS+=("$tool"); fi
    done < <(node "$HELPERS_DIR/store.mjs" made-list "$STATE_FILE" local tool)
  fi
  if [[ ${#BREW_TOOLS[@]} -gt 0 ]]; then print_plan 'setup.sh が Homebrew で入れたので、消すもの' "${BREW_TOOLS[*]}"; fi
}

has_local_targets() {
  [[ ${#BREW_TOOLS[@]} -eq 0 ]] || return 0
  [[ -n "$LOCAL_PLAN_FILE" ]] || return 1
  [[ -n "$(local_lines delete)$(local_lines revert)" ]]
}

# 残っている作業があるかどうかを返します。残っているあいだは、次の実行で使う記録とシークレットを消しません。
work_is_left() {
  [[ ${#FAILED_ITEMS[@]} -gt 0 || ${#UNDECIDED_ITEMS[@]} -gt 0 || ${#MANUAL_ITEMS[@]} -gt 0 ]]
}

# サインアウトして、手元のファイルを消してよいかどうかを返します。
#   手順を選んで実行したときも、Cloudflare に残っているものがないことと、手作業が済んでいることを確かめます。
ready_to_finish() {
  if work_is_left; then return 1; fi
  check_left_over
  if work_is_left; then return 1; fi
  if [[ $GUIDES_DONE -eq 0 ]]; then destroy_guides; fi
  ! work_is_left
}

# ------------------------------------------------------------
# guides: 手作業で消すものを案内する
# ------------------------------------------------------------

# setup.sh を実行したときに案内した手作業かどうかを返します。
was_guided() { [[ "$(state_get "guided.$1")" == yes ]]; }

# webhook_is_used: 通知用の Webhook の URL が保管されているかどうかを返します。使わないときは disabled が入っています。
webhook_is_used() {
  [[ -f "$SECRETS_FILE" ]] || return 1
  node -e '
const secrets = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))
process.exit(/^https:/.test(secrets.ALERT_WEBHOOK_URL ?? "") ? 0 : 1)' "$SECRETS_FILE"
}

# 今回の実行で、案内を済ませたかどうかです。
GUIDES_DONE=0
destroy_guides() {
  GUIDES_DONE=1
  guide_restore
  guide_manual_settings
  guide_webhook
  guide_api_keys
  guide_r2_subscription
  guide_copies
  if [[ ${#GUIDED[@]} -eq 0 ]]; then note '手作業で消すものはありません。'; fi
}

# 今回の実行で、案内の対象になった手作業の ID です。
declare -a GUIDED=()

# はじめからあったもののうち、setup.sh が変えて、コマンドでは元に戻せないものを案内します。
guide_restore() {
  local lines
  # 手順を選んで実行したときは、まだ全体を調べていないことがあります。
  if [[ $VERIFIED -eq 0 ]]; then make_plan; fi
  lines="$(plan_lines guides)"
  [[ -n "$lines" ]] || return 0
  GUIDED+=(restore)
  manual_step restore later '' 'はじめからあったものを、setup.sh を使う前の状態に戻す' \
    'setup.sh は、はじめからあったものを使い、内容を変えました。変える前の状態に戻します。' \
    'cf に戻すコマンドがないものと、戻してよいかをスクリプトでは決められないものがあるためです。' \
    '操作ごとに、次の行に書いています。' \
    "$lines" \
    'スクリプトからは確かめられません。戻し終えたことを、スクリプトに伝えてください。'
  if [[ $DRY_RUN -eq 1 || "$MANUAL_RESULT" != done ]]; then return 0; fi
  # 戻し終えたものは、はじめからあったものとして記録し直します。あとで別のものを案内するときに備えて、済んだという記録も消します。
  read_fields guided
  while next_record; do write_record "${RECORD[@]}"; done
  state_unset "$MANUAL_KEY.restore"
}

# setup.sh の案内を見て、利用者がダッシュボードで行った設定を案内します。スクリプトが作ったものではないので、記録がありません。
guide_manual_settings() {
  local steps='' number=0
  add_step() {
    number=$((number + 1))
    steps+="${steps:+$'\n'}$number. $1"
  }
  if was_guided r2-lock || was_guided r2-lifecycle; then
    if [[ "$(made_origin bucket "$AUDIT_BUCKET")" == found ]]; then
      add_step "R2 バケット $AUDIT_BUCKET に、監査記録を保持するルールと消すルールを手で足していたら、外します。
   開くページ: https://dash.cloudflare.com/?to=/:account/r2/overview のバケットの Settings"
    fi
  fi
  if was_guided spend-alert; then
    add_step "Workers と Durable Objects の利用額の通知を設定していたら、消します。
   開くページ: https://dash.cloudflare.com/?to=/:account/billing の Spend Management"
  fi
  if was_guided budget-alert; then
    add_step "アカウント全体の利用額の通知（Budget alert）を作っていて、ほかに使わないなら、消します。
   開くページ: https://dash.cloudflare.com/?to=/:account/billing の Billable Usage"
  fi
  if was_guided alert-email; then
    add_step "通知メールの送信元のドメイン ${ALERT_EMAIL_FROM##*@} を登録していて、ほかに使わないなら、登録を取り消します。
   開くページ: https://dash.cloudflare.com/?to=/:account/email-service/sending
   取り消したあとも、_dmarc.${ALERT_EMAIL_FROM##*@} の TXT レコードは残ります。setup.sh を使う前になかったものなら、DNS の画面で消します。"
  fi
  if was_guided waf-room; then
    add_step "WAF のカスタムルールの空きを作るために消したルールがあれば、作り直します。
   開くページ: https://dash.cloudflare.com/?to=/:account/:zone/security/waf/custom-rules"
  fi
  if was_guided rate-limit; then
    add_step "レート制限ルールの空きを作るために消したルールがあれば、作り直します。
   開くページ: https://dash.cloudflare.com/?to=/:account/:zone/security/waf/rate-limiting-rules"
  fi
  if was_guided deploy; then
    add_step "Worker のホスト名と同じ名前の DNS レコードを、デプロイのエラーを直すために消していたら、必要なものを作り直します。
   開くページ: https://dash.cloudflare.com/?to=/:account/:zone/dns/records"
  fi
  if was_guided zone && [[ "$(made_origin zone "$ZONE")" == found ]]; then
    add_step "ゾーン $ZONE を、setup.sh の案内を見て Cloudflare に追加したか、ネームサーバーを切り替えていて、ほかに使わないなら、元に戻します。
   先に、ドメインを登録した会社の画面で、DS レコードがあれば消し、ネームサーバーを前のものに戻します。
   そのあとで、ゾーンの Overview の Advanced Actions にある Remove from Cloudflare を選びます。
   開くページ: https://dash.cloudflare.com/?to=/:account/:zone/
   説明: https://developers.cloudflare.com/fundamentals/manage-domains/remove-domain/"
  fi
  unset -f add_step
  [[ -n "$steps" ]] || return 0
  GUIDED+=(manual-settings)
  manual_step manual-settings later '' 'setup.sh の案内を見て、手で行った設定を戻す' \
    'setup.sh が案内した手作業のうち、あなたがダッシュボードで行った設定を元に戻します。' \
    'スクリプトは案内しただけなので、何を作り、何を消したのかを記録していません。' \
    '操作ごとに、次の行に書いています。' \
    "$steps" \
    'スクリプトからは確かめられません。すべて済ませたことを、スクリプトに伝えてください。'
}

guide_webhook() {
  if ! webhook_is_used && ! manual_is_done webhook; then return 0; fi
  GUIDED+=(webhook)
  manual_step webhook later '' '監視の通知に使った Webhook を消す' \
    'この構成からの通知を受け取るために作った Webhook の URL を、使えなくします。
URL を知っている人は誰でも、そのチャンネルにメッセージを送れるためです。' \
    'Webhook を作ったサービス（Slack など）に、あなたの権限でサインインする必要があります。' \
    'https://api.slack.com/apps（Slack で作ったとき）' \
    '1. 上のページで、通知のために作ったアプリを選びます。
2. Incoming Webhooks を開き、通知に使っていた URL の行で Remove を選びます。
3. アプリをほかに使っていなければ、Basic Information の一番下の Delete App で、アプリごと消します。
ほかのサービスで作った Webhook も、同じように、そのサービスの画面で消します。' \
    'スクリプトからは確かめられません。消したことを、スクリプトに伝えてください。'
}

guide_api_keys() {
  local names='TypeSafe AI' pages='TypeSafe AI: https://console.typesafe.ai/keys' has=1
  if secret_has TYPESAFE_API_KEY; then has=0; fi
  if secret_has ANTHROPIC_API_KEY; then
    if [[ $has -eq 0 ]]; then
      names='TypeSafe AI と Anthropic'
      pages+=$'\nAnthropic: https://platform.claude.com/keys/api-keys'
    else
      names='Anthropic' pages='Anthropic: https://platform.claude.com/keys/api-keys'
    fi
    has=0
  fi
  if [[ $has -ne 0 ]] && ! manual_is_done api-keys; then return 0; fi
  GUIDED+=(api-keys)
  manual_step api-keys later '' "$names の API キーを消す" \
    'この構成のために発行した API キーを、使えなくします。残しておくと、キーを知っている人が、あなたの契約で利用できるためです。' \
    'API キーは、それぞれのサービスに本人がサインインして管理します。スクリプトには、キーを消す権限がありません。' \
    "$pages" \
    '1. 上のページで、この構成のために発行したキーを選び、消します。
2. ほかの用途にも使っているキーは、消さずに残します。
3. この構成のために設定した利用額の上限があれば、必要に応じて戻します。' \
    'スクリプトからは確かめられません。消したことを、スクリプトに伝えてください。'
}

guide_r2_subscription() {
  was_guided r2-enable || return 0
  GUIDED+=(r2-subscription)
  manual_step r2-subscription later '' 'R2 の利用の申し込みを取り消す' \
    'setup.sh の案内を見て申し込んだ、R2 の利用（R2 subscription）をやめます。
R2 をほかの用途で使っているときや、これから使うときは、そのままにします。使わない月の料金はかかりません。
  料金の出典: https://developers.cloudflare.com/r2/pricing/' \
    '契約の取り消しは、本人がダッシュボードで確かめて行う操作です。cf コマンドにはありません。' \
    'https://dash.cloudflare.com/?to=/:account/billing/subscriptions
  説明: https://developers.cloudflare.com/billing/manage/cancel-subscription/' \
    '1. 上のページで、R2 の行を探します。
2. Cancel を選び、画面の案内に従って確定します。支払い済みの期間が終わるまでは使えます。' \
    'スクリプトからは確かめられません。取り消したか、そのままにすると決めたことを、スクリプトに伝えてください。'
}

# 手元のほかに置いた、シークレットと証明書の控えを案内します。
guide_copies() {
  if [[ ! -f "$SECRETS_FILE" ]] && ! compgen -G "$STATE_DIR/*-client.*" >/dev/null && ! manual_is_done copies; then return 0; fi
  GUIDED+=(copies)
  local steps='1. パスワード管理ツールなどに控えた secrets.json と、最初の利用者のパスワードを消します。'
  if compgen -G "$STATE_DIR/*-client.pem*" >/dev/null; then
    steps+='
2. 管理用のサーバーとアプリのサーバーに置いた、クライアント証明書と秘密鍵（admin-client と app-client の .pem と .key）を消します。
3. 認可サーバーと API を使っていたアプリがあれば、接続先とクライアント ID の設定を消します。'
  else
    steps+='
2. 認可サーバーと API を使っていたアプリがあれば、接続先とクライアント ID の設定を消します。'
  fi
  manual_step copies later '' 'シークレットと証明書の控えを消す' \
    'このフォルダーのほかに置いた、シークレット、秘密鍵、証明書の控えを消します。
署名鍵と証明書は、認可サーバーを消したので、もう使えません。' \
    'どこに控えたのかは、スクリプトには分かりません。' \
    'ありません（控えを置いた場所を開きます）' \
    "$steps" \
    'スクリプトからは確かめられません。消したことを、スクリプトに伝えてください。'
}

# ------------------------------------------------------------
# signout: Cloudflare からサインアウトする
# ------------------------------------------------------------

destroy_signout() {
  local signed_in=0
  if [[ $SIGNED_IN_BY_SCRIPT -eq 1 || "$(made_origin signin cf)" == created ]]; then signed_in=1; fi
  if [[ $signed_in -eq 0 ]] && ! token_was_made; then
    note 'setup.sh がサインインした記録はありません。cf のサインインは、そのままにします。'
    return 0
  fi
  if [[ $DRY_RUN -eq 0 ]] && ! ready_to_finish; then
    note '残っている作業があるので、もう一度実行するときのために、サインインしたままにします。'
    return 0
  fi

  if [[ $signed_in -eq 1 ]]; then
    if cf_try_change auth logout; then
      forget_made signin cf
      removed 'cf のサインイン（cf auth login で許可した、アカウントの操作）'
      note 'ほかの作業で cf を使うときは、cf auth login でサインインし直してください。'
    else
      show_cf_failure auth logout
      failed 'サインアウトできませんでした: cf auth logout'
    fi
  fi
  guide_api_token
}

# setup.sh の案内を見て作った API トークンがありそうかどうかを返します。
token_was_made() {
  [[ -n "${CLOUDFLARE_API_TOKEN:-}" ]] || was_guided api-token || was_guided workers-ai-token
}

# API トークンは、このスクリプトも使います。Cloudflare の操作がすべて済んだあとで案内します。
guide_api_token() {
  token_was_made || return 0
  local title='Cloudflare の API トークンを消す'
  local steps='1. 上のページで、この構成のために作ったトークン（setup.sh の案内のとおりに作ったなら、名前は base-rag-api-setup）を探します。
2. メニューから Delete を選んで消します。ほかの用途にも使っているトークンは、消さずに残します。'
  if was_guided workers-ai-token; then steps+='
3. 資料の登録のために Workers AI の API トークンを作っていたら、同じように消します。'; fi
  manual_step cloudflare-token later '' "$title" \
    'setup.sh とこのスクリプトが Cloudflare を操作するために使った API トークンを、使えなくします。' \
    'トークンを消すと、このスクリプトが Cloudflare を操作できなくなります。トークンの管理には、本人のサインインも必要です。' \
    'https://dash.cloudflare.com/profile/api-tokens' \
    "$steps" \
    'スクリプトからは確かめられません。消したことを、スクリプトに伝えてください。'
  # あとで消すときも、手元のファイルを消すところまで進みます。もう一度実行するときには、このトークンが使えなくなっているためです。
  if [[ $DRY_RUN -eq 0 && "$MANUAL_RESULT" == pending ]]; then
    unset 'MANUAL_ITEMS[-1]'
    LAST_ITEMS+=("$title（上の案内）")
  fi
}
# 手元のファイルを消したあとに残る手作業です。
declare -a LAST_ITEMS=()

# ------------------------------------------------------------
# local: 手元のファイルを消す
# ------------------------------------------------------------

destroy_local() {
  local action name message
  if [[ -z "$LOCAL_PLAN_FILE" ]] || [[ -z "$(local_lines delete)$(local_lines revert)" ]]; then
    note '手元に、消すファイルはありません。'
    return 0
  fi
  if [[ $DRY_RUN -eq 1 ]]; then
    while IFS= read -r -d '' action && IFS= read -r -d '' name; do
      if [[ "$action" == revert ]]; then restored "$name"; else removed "$name"; fi
    done < <(node "$HELPERS_DIR/local-files.mjs" names "$LOCAL_PLAN_FILE")
    return 0
  fi

  if ! ready_to_finish; then
    note '残っている作業があるので、手元のファイルは消しません。次に実行するときに、作業の記録とシークレットを使うためです。'
    note '残っている作業を済ませて、もう一度実行すると消します。'
    return 0
  fi

  # 読み書きしている途中のファイルを消さないように、内容を調べ直してから消します。
  make_local_plan
  node "$HELPERS_DIR/local-files.mjs" apply "$LOCAL_PLAN_FILE" >"$WORK_TMP/local-result.bin" || die '手元のファイルを消せませんでした。'
  while IFS= read -r -d '' action && IFS= read -r -d '' name && IFS= read -r -d '' message; do
    if [[ -n "$message" ]]; then
      failed "$name を消せませんでした。$message"
    elif [[ "$action" == revert ]]; then
      restored "$name"
    else
      removed "$name"
    fi
  done <"$WORK_TMP/local-result.bin"
  note 'pnpm と npm がホームディレクトリーに残した、パッケージのキャッシュは消しません。ほかのプロジェクトも使うためです。'
}

# ------------------------------------------------------------
# tools: setup.sh が入れたコマンドを消す
# ------------------------------------------------------------

# このあとは、Node.js を使いません。setup.sh が入れた Node.js も、ここで消すためです。
destroy_tools() {
  local tool
  if [[ ${#BREW_TOOLS[@]} -eq 0 ]]; then
    note 'setup.sh が Homebrew で入れたコマンドはありません。'
    return 0
  fi
  if [[ $DRY_RUN -eq 0 ]] && { work_is_left || [[ -f "$STATE_FILE" ]]; }; then
    note '残っている作業があるので、コマンドはまだ消しません。もう一度実行するときに使うためです。'
    return 0
  fi
  note "setup.sh が Homebrew で入れたコマンド: ${BREW_TOOLS[*]}"
  for tool in "${BREW_TOOLS[@]}"; do
    if [[ $DRY_RUN -eq 1 ]]; then
      note "--dry-run なので実行しません: brew uninstall $tool"
      removed "コマンド $tool（Homebrew）"
      continue
    fi
    if ! confirm "$tool を消しますか。ほかの作業でも使っているなら n と答えてください" y; then
      note "残しました: $tool（消すときのコマンド: brew uninstall $tool）"
      continue
    fi
    # ほかのパッケージが使っているものは、Homebrew が消さずにエラーを返します。
    if brew uninstall "$tool"; then
      removed "コマンド $tool（Homebrew）"
    else
      note "残しました: $tool（Homebrew が消せませんでした。上のエラーを確かめてください）"
    fi
  done
  note '一緒に入ったパッケージのうち、使われなくなったものは、brew autoremove で消せます。'
}

# ------------------------------------------------------------
# summary: 結果をまとめる
# ------------------------------------------------------------

destroy_summary() {
  local item
  say '============================================================'
  if [[ $DRY_RUN -eq 1 ]]; then say 'まとめ（--dry-run。何も変えていません）'; else say 'まとめ'; fi
  say '============================================================'

  if [[ $DRY_RUN -eq 1 ]]; then
    print_items '消す予定のもの' "${REMOVED_ITEMS[@]}"
    print_items '元に戻す予定のもの' "${RESTORED_ITEMS[@]}"
  else
    print_items '今回の実行で消したもの' "${REMOVED_ITEMS[@]}"
    print_items '元に戻したもの' "${RESTORED_ITEMS[@]}"
  fi
  print_items '消せなかったもの' "${FAILED_ITEMS[@]}"
  if [[ ${#FAILED_COMMANDS[@]} -gt 0 ]]; then
    note '失敗したコマンド'
    for item in "${FAILED_COMMANDS[@]}"; do note "  $item"; done
  fi
  print_items 'あなたが決めることが残っているもの' "${UNDECIDED_ITEMS[@]}"
  print_items '見てほしいこと' "${ATTENTION_ITEMS[@]}"

  if [[ ${#RESTORABLE_DATABASES[@]} -gt 0 ]]; then
    say ''
    say '消した D1 データベースは、7 日以内なら次のコマンドで戻せます'
    for item in "${RESTORABLE_DATABASES[@]}"; do note "$item"; done
    note "サインアウトしているときは、先に npx -y cf@$CF_VERSION auth login でサインインします。"
  fi

  if [[ ${#MANUAL_ITEMS[@]} -gt 0 ]]; then
    say ''
    say '残っている手作業'
    for item in "${MANUAL_ITEMS[@]}"; do note "- ${item#*|}（${item%%|*}）"; done
  fi

  say ''
  if [[ $DRY_RUN -eq 1 ]]; then
    say '消すときは、次のコマンドを実行してください。'
    note "$RESUME_COMMAND"
  elif work_is_left; then
    say '残っているものを片付けてから、もう一度実行してください。消し終えたものは、飛ばして進みます。'
    note "$RESUME_COMMAND"
    if [[ ${#MANUAL_ITEMS[@]} -gt 0 ]]; then note '済ませた手作業は、--done <かっこの中の ID> を付けて、スクリプトに伝えます。'; fi
  elif [[ ${#LAST_ITEMS[@]} -gt 0 ]]; then
    say '最後に、次の作業をしてください。済ませたら、消す作業は終わりです。もう一度実行する必要はありません。'
    for item in "${LAST_ITEMS[@]}"; do note "- $item"; done
  elif [[ -n "$ONLY_STEP$FROM_STEP" ]]; then
    say '指定した手順は済みました。'
  else
    say 'setup.sh が作ったものと変えた設定は、すべて元に戻りました。'
  fi
}
