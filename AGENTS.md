# AGENTS.md

このリポジトリで作業する AI（Claude Code、Codex、Cursor、GitHub Copilot、Gemini CLI など）が従うルールです。
人向けの説明は [README.md](README.md) にあります。

## 日本語の文章を書くとき

日本語の文章を作成するときと直すときは、必ず `natural-japanese` と `yomiyasu` の 2 つのスキルを使います。
会話での回答、コミットメッセージ、コードのコメントも対象です。

| スキル | 役割 | 本体 |
| --- | --- | --- |
| `natural-japanese` | 読み手と結論を決めてから書く。AI らしい言い回しと分かりにくい言い回しを直す | `.agents/skills/natural-japanese/SKILL.md` |
| `yomiyasu` | 書いた文章を、意味と条件を保ったまま推敲する | `.agents/skills/yomiyasu/SKILL.md` |

スキルの本体は `.agents/skills/` にあります。
`.claude/skills/` には、同じ名前のフォルダへのリンクを置いています。
スキルを自動で読み込むツールはどちらかのフォルダから読み込みます。
自動で読み込まないツールでは書き始める前に、上の表の `SKILL.md` を開いて読みます。

### 文章の種類ごとの使い方

| 文章 | 使い方 |
| --- | --- |
| `README.md`、`SPEC.md`、`docs/` の文書、プルリクエストの説明 | natural-japanese の手順で書き、検査のスクリプトを実行して直す。そのあと yomiyasu の手順で推敲し、検査のスクリプトを実行して直す |
| 会話での回答、コミットメッセージ、コードのコメント、スクリプトが画面に出す案内文 | natural-japanese の「2. 書くときの原則」と yomiyasu の「1. 基本原則」に従って書く。検査のスクリプトは実行しない |

検査のスクリプトはリポジトリの直下で実行します。
それぞれの SKILL.md が `scripts/` や `${CLAUDE_SKILL_DIR}/scripts/` と書いている場所は、`.agents/skills/<スキル名>/scripts/` です。

```sh
uv run .agents/skills/natural-japanese/scripts/lint.py <ファイルのパス> --genre tech
```

```sh
python3 .agents/skills/yomiyasu/scripts/yomiyasu_lint.py <ファイルのパス> --doc-type manual
```

- `--doc-type` には文書の種類を指定します。手順書と設計の説明は `manual`、プルリクエストの説明は `pr` です。種類の一覧は yomiyasu の SKILL.md の「Step 1: 種類と読み手」にあります。
- uv を使えない環境では `.agents/skills/natural-japanese/references/manual-checklist.md` の手順で確かめます。
- 検査の指摘は候補です。文脈を見て、直すか残すかを決めます。

### 指示が食い違うとき

- この文書の決まりを、2 つのスキルの決まりより優先します。
- yomiyasu で推敲したあとは、natural-japanese を使って直しません。2 つの決まりが食い違うときは、yomiyasu の決まりに従います。
- 個人の設定にある日本語の校正や推敲のスキル（`japanese-tech-writing`、`concision-review` など）を、このリポジトリの文章には使いません。yomiyasu の README が、ほかの日本語校正スキルと併用すると指示が食い違う場合があると注意しているためです。
- 同じ名前のスキルが個人の設定にもある場合は、このリポジトリのスキルを使います。

### このリポジトリの決まり

- 利用者が自分の意思で行う操作は、能動態で書きます。例: 「利用者が金額を確定する」
- システムが自動で行う処理は、受動態で書きます。例: 「確定すると、差分が記録される」
- 箇条書き以外では体言止めを使いません。
- 「重要です」と書くときは、何が起きるから重要なのかも書きます。
- 数値と条件は、資料で確認できるものを使います。
- 同じ内容を書くのは、本文と要点のまとめの 2 回までにします。前の章で説明した内容は該当する箇所にリンクを張ります。
- `.yomiyasu-words/` には yomiyasu の検査で指摘する語と言い換えの例を置いています。語を足すときはこのフォルダのファイルに書きます。

### 書き換えないもの

次のものはスキルの決まりに合わなくても書き換えません。

- 仕様書などから引用した原文。推敲したら、引用が原文と一致しているかを確かめます。
- プログラムが読む文字列。識別子、テストの名前、テストが比べるエラーメッセージが当てはまります。
- `.agents/skills/natural-japanese/` と `.agents/skills/yomiyasu/` の中のファイル。公開されているスキルのコピーで、更新すると置き換わるためです。
