#!/usr/bin/env bash
#
# setup.sh が作ったものと変えた設定を、すべて元に戻します。
# Cloudflare のリソース、手元の設定ファイルとシークレット、setup.sh が入れた依存パッケージとコマンドが対象です。
#
#   ./destroy.sh            消すものを表示し、確かめてから消します
#   ./destroy.sh --dry-run  何も変えずに、消すものを表示します
#   ./destroy.sh --help     使い方を表示します
#
# setup.sh は、作ったもの、変えたもの、はじめからあったものを、作業の記録（.production/state.json）に残しています。
# この記録を見て、作ったものを消し、変えたものを元の値に戻します。setup.sh が作っていないものは消しません。
# コマンドで行えない操作は、目的、開くページ、操作を表示し、済むのを待ってから先へ進みます。
# 何度実行しても、同じ結果になります。途中で止まったときは、もう一度実行すると、残りを消します。
#
# 手順の本体は scripts/production/destroy/ に、共用する部品は scripts/production/lib.sh にあります。
#
# 終了コード
#   0: すべて済みました（消す前の確認でやめたときも 0 です）
#   1: エラーで止まったか、消せなかったものがあります
#   2: 必要な設定がありません（端末でない実行のとき）
#   3: 手作業か、利用者が決めることが残っています
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/scripts/production" && pwd)"
# shellcheck source=scripts/production/lib.sh
source "$SCRIPT_DIR/lib.sh"
# サインインと設定の読み取りは、setup.sh の手順と同じ関数を使います。
for step_file in "$SCRIPT_DIR"/steps/*.sh "$SCRIPT_DIR"/destroy/*.sh; do
  # shellcheck source=/dev/null
  source "$step_file"
done

# 手順の一覧です。「ID|見出し」の形で、実行する順に書きます。
# 手順の本体は、destroy_<ID のハイフンを下線に替えた名前> の関数です。
STEPS=(
  'prereq|必要なコマンドを確かめる'
  'settings|設定と作業の記録を確かめる'
  'signin|Cloudflare にサインインしているかを確かめる'
  'plan|消すものを確かめる'
  'workers|5 つの Worker を消す'
  'hostnames|Worker のホスト名の証明書と DNS レコードを消す'
  'mtls|クライアント証明書を使う接続の設定を消す'
  'waf|WAF のルールを消す'
  'queues|Queue を消す'
  'r2|R2 バケットを空にして消す'
  'd1|D1 データベースを消す'
  'vectorize|Vectorize のインデックスを消す'
  'ai-gateway|AI Gateway を消す'
  'turnstile|Turnstile ウィジェットを消す'
  'email|通知メールの送信元と宛先の登録を消す'
  'spend|利用額の通知を消す'
  'zone|setup.sh が追加したゾーンを消す'
  'verify|消し終えたかを確かめる'
  'guides|手作業で消すものを案内する'
  'signout|Cloudflare からサインアウトする'
  'local|手元のファイルを消す'
  'tools|setup.sh が入れたコマンドを消す'
  'summary|結果をまとめる'
)

# どの手順を実行するときにも、先に実行する手順です。消すものを確かめるまでは、何も消しません。
BASE_STEPS=(prereq settings signin plan)

# --done で指定できる手作業の ID です。
DONE_IDS=(nameservers restore manual-settings api-keys webhook cloudflare-token r2-subscription copies)

usage() {
  cat <<'USAGE'
使い方: ./destroy.sh [オプション]

setup.sh が作ったものと変えた設定を、すべて元に戻します。
Cloudflare のリソース、手元の設定ファイルとシークレット、setup.sh が入れた依存パッケージとコマンドが対象です。
setup.sh が作っていないものは消しません。はじめからあったものを setup.sh が変えたときは、変える前の値に戻します。

消すものの一覧を表示し、ゾーンの名前を入力して確かめてから、消し始めます。
監査記録、登録した利用者、署名鍵などのデータも消えます。残したいデータは、実行する前に書き出してください。
コマンドで行えない操作は、案内を表示し、済むのを待ってから先へ進みます。
途中で止まったときは、もう一度実行すると、残りを消します。

オプション
  --dry-run             何も変えずに、消すものと実行するコマンドを表示します
  --list                手順の一覧を表示して終わります
  --step <ID>           その手順だけを実行します（準備の手順と、消すものの確認は、いつも先に実行します）
  --from <ID>           その手順から最後までを実行します
  --done <ID>           手作業を済ませたことを、スクリプトに伝えます。何回でも指定できます
  --include-unrecorded  setup.sh が作ったのかを作業の記録から決められないものも、名前が合えば消します
  --yes                 消す前の確認に、すべて「はい」と答えます
  --help                この説明を表示します

設定
  setup.sh と同じ設定ファイル（リポジトリの直下の production.env）と、作業の記録（.production/）を読みます。
  cf auth login を使わないときは、API トークンを環境変数 CLOUDFLARE_API_TOKEN に入れます。

終了コード
  0  すべて済みました（消す前の確認でやめたときも 0 です）
  1  エラーで止まったか、消せなかったものがあります。表示された原因を直してから、もう一度実行します
  2  必要な設定がありません。表示された設定を書いてから、もう一度実行します（端末でない実行のとき）
  3  手作業か、あなたが決めることが残っています。表示された案内のとおりに済ませてから、もう一度実行します

消すものの説明と、手で操作する手順は docs/本番構成/04_破棄の手順.md にあります。
USAGE
}

# setup.sh が作ったという記録がないものも消すかどうかです。
INCLUDE_UNRECORDED=0
extra_option() {
  [[ "$1" == --include-unrecorded ]] || return 1
  INCLUDE_UNRECORDED=1
}

parse_options "$@"

lib_init
RESUME_COMMAND="$(quote_args "$REPO_ROOT/destroy.sh")"
ensure_tool 'Node.js 22.18 以上' node_is_ready node https://nodejs.org/ 'このスクリプトは、作業の記録を Node.js で読み書きします。'
load_settings

if [[ $DRY_RUN -eq 1 ]]; then
  say '--dry-run で実行しています。Cloudflare の設定も、手元のファイルも変えません。'
fi

run_steps destroy

if [[ ${#FAILED_ITEMS[@]} -gt 0 ]]; then exit 1; fi
if [[ $DRY_RUN -eq 1 ]]; then exit 0; fi
if [[ ${#MANUAL_ITEMS[@]} -gt 0 || ${#UNDECIDED_ITEMS[@]} -gt 0 || ${#LAST_ITEMS[@]} -gt 0 ]]; then exit 3; fi
exit 0
