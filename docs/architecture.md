# RAG のアーキテクチャとデータ登録

RAG（検索拡張生成）は、質問ごとに関連する資料を探し、その本文をモデルに渡して回答を作る方法である。このシステムでは、セットアップ時点の Git コミットが回答の出典になる。

ローカル CLI はファイルを検索可能な小片（チャンク）に分け、本文と、その意味を数値の配列に写した**埋め込みベクトル**を Vectorize に保存する。Cloudflare Worker は質問を同じモデルでベクトルに変換し、近いチャンクを取得する。どの版を検索するかは、CLI がデプロイ時に Worker に渡す `namespace` で決まる。

セットアップから試す場合は [README](../README.md)、認証から検索・根拠判定・回答生成までをコード順に追う場合は [Hono RAG API の実装ガイド](./rag-api.md) を参照。

## 実行場所とデータの流れ

```mermaid
flowchart TD
    subgraph Local["ローカル環境"]
        Repo["Git HEAD"]
        CLI["登録 CLI"]
        Repo -->|"本文"| CLI
    end
    subgraph CF["Cloudflare アカウント"]
        W["Hono Worker"]
        AI["Workers AI"]
        DB["Vectorize インデックス"]
    end
    Client["API クライアント"] -->|"認証・質問"| W
    CLI -->|"本文の埋め込み"| AI
    CLI -->|"チャンク登録"| DB
    CLI -->|"デプロイ"| W
    W -->|"埋め込み・順位付け・生成"| AI
    W -->|"チャンク検索"| DB
    W -->|"判定"| J["AI Gateway → Jev"]
    W -->|"Claude で生成"| Claude["Anthropic API"]
```

Git を読むのはセットアップ時だけである。問い合わせ時には Vectorize の metadata から本文と出典を取得するため、セットアップに使ったマシンを停止しても API は動作する。登録時には選択された本文が Workers AI と Vectorize に送られる。問い合わせ時には検索先判定用の質問、続いて選ばれた本文が Jev に送られ、回答生成時には質問と上位資料が選択したプロバイダーに渡る。[登録用の Cloudflare 接続](../app/scripts/cloudflare.ts) · [問い合わせ処理](../app/src/rag.ts)

## コードの配置

| 場所 | 責務・読み始めるファイル |
| --- | --- |
| リポジトリのルート | `setup.sh` が Node.js・Git を確認し、指定バージョンの pnpm で依存を導入して CLI を起動する。`package.json`、ロックファイル、`tsconfig.json` はここで管理。[起動スクリプト](../setup.sh) |
| `app/scripts/` | ローカルで動く登録・デプロイ処理。設定、チャンク生成、アップロード、反映確認、デプロイの順序を [setup.ts](../app/scripts/setup.ts) から追える |
| `app/src/` | Workers 上で動く API。HTTP の入口は [worker.ts](../app/src/worker.ts)、1 質問の処理全体は [rag.ts](../app/src/rag.ts)。埋め込みモデル、次元数、チャンクの型は [config.ts](../app/src/config.ts) を CLI と共有 |
| `app/test/` | Git リポジトリを一時作成する [コーパスのテスト](../app/test/corpus.test.ts)、登録を模擬する [インデックスのテスト](../app/test/ingest.test.ts)、質問と応答を通して確認する [API のテスト](../app/test/worker.test.ts) |
| `docs/` | 本書と [API の実装ガイド](./rag-api.md)。技術選定の背景と将来の拡張案は [SPEC.md](../SPEC.md) |

## 一つの設定が Worker の検索先に変わるまで

このテンプレート自身を例にする。次の JSON をクローンのルートに `reader.rag.json` として保存し、同じディレクトリでコマンドを実行する。`--plan` はコミット済みの実ファイルを分割し、各インデックスの件数と対象コミットを表示する。ここまではクラウドの API キーが不要である。

```json
{
  "repository": ".",
  "worker": "reader-rag",
  "mode": "cloudflare",
  "indexes": [
    {"name": "api", "kind": "source", "paths": ["app/src/worker.ts"], "description": "HTTP の認証と入力検証"},
    {"name": "checks", "kind": "tests", "paths": ["app/test/worker.test.ts"], "description": "API の期待値とエラーケース"},
    {"name": "manuals", "kind": "docs", "paths": ["README.md"], "description": "導入手順と使い方"}
  ]
}
```

```sh
./setup.sh --plan --config ./reader.rag.json
node -e 'const fs = require("node:fs"); const c = JSON.parse(fs.readFileSync("wrangler.jsonc", "utf8")); console.log(c.main, c.vectorize, c.vars.RAG_INDEXES)'
```

生成された `wrangler.jsonc` の `main` は `app/src/worker.ts`。`api` については次の対応関係を確認できる。ここで `kind` を共有するインデックスを追加しても、それぞれ別の物理インデックスとして管理できる。

| 値 | 例 | 実装での使い道 |
| --- | --- | --- |
| 論理名 `name` | `api` | Jev の質問のキーと API の `indexes` に使用 |
| 資料の種類 `kind` | `source` | パスの既定値、扱える拡張子、分割器、チャンクの metadata を決定 |
| 物理インデックス名 | `reader-rag-api` | Wrangler が作成・登録する Cloudflare リソース。`<worker>-<name>` |
| バインディング名 | `IDX_API` | Worker が `env.IDX_API` として物理インデックスを参照。論理名のハイフンはアンダースコアに変換 |
| `namespace` | 生成結果の 32 桁の 16 進文字列 | そのインデックスで今回検索するチャンク集合 |
| `description` | `HTTP の認証と入力検証` | 質問にこの検索先が必要かを Jev が判断する材料 |

`--config` の相対パスはコマンドを呼んだディレクトリ、`repository` は JSON のあるディレクトリ、`paths` と `exclude` は対象の Git ルートが基準である。対話モードはテンプレートのルートに `rag.config.json` を保存する。`--config` で指定した JSON は入力として読み込む。名前は小文字英字で始め、英数字と途中のハイフンを使える。論理名の重複と 63 文字を超える物理インデックス名は設定の検証で検出する。[設定スキーマと Worker 設定の生成](../app/scripts/config.ts) · [対話入力](../app/scripts/prompts.ts)

## コミット済みのファイルからチャンクを作る

1. **コミットを固定する。** `buildCorpus()` が対象の `HEAD^{commit}` を解決し、`git ls-tree` でツリーを列挙する。各ファイルはそのツリー内のオブジェクト ID を `git cat-file blob` に渡して読む。作業ツリーに未コミットの編集があっても、保存する本文と出典のコミットが一致する。
2. **インデックスごとに対象を判定する。** 通常ファイルのうち、対応する拡張子で、対象パスに一致し、除外パスに一致しないものを採る。ツリー内に実在する名前は文字どおりに照合するため、`app/(auth)` や `[id]` も指定できる。既定の `tests` はテスト用ディレクトリと `*.test.*`・`*.spec.*` を含み、`source` はそれらを除く。シンボリックリンク、サブモジュール、NUL を含むファイル、非 UTF-8、`node_modules`・`dist`・`vendor` などは読み飛ばす。
3. **ファイルの構造で切る。** TypeScript・JavaScript 系のコードとテストは TypeScript Compiler API でトップレベル文ごとに分割する。大きなクラスはメンバーに分け、検索用にクラス名を付ける。入れ子の `describe` と `test` は親の文の中に入る。Markdown・MDX は remark でルート直下の見出しの位置を取得し、次の見出しまでの原文を切り出す。冒頭の前書きは独立した区間になり、コードフェンス内の `#` はコードとして残る。
4. **長さと保存サイズを調整する。** 1,800 文字を超える区間は LangChain で再分割する。オーバーラップの設定は 200 文字。空白だけの区間を除き、同じファイル内の同一チャンクをまとめる。さらに `fitMetadata()` が JSON の UTF-8 バイト数を測り、10 KiB を超えれば本文を半分ずつに分割する。パスなどの固定部分だけでも収まらない場合は、対象ファイルを示すエラーで停止する。

ファイルが複数の対象範囲に一致した場合は、一度分割した本文を各インデックスに書く。すべてのインデックスが空ならセットアップは登録前に停止する。一部だけ空の場合は件数 0 を表示して続行する。[ファイル選択とコーパス構築](../app/scripts/corpus.ts) · [AST 分割とサイズ制限](../app/scripts/chunks.ts)

## Vectorize に何が入るか

チャンクは一時ディレクトリの `<論理名>.chunks.ndjson` に 1 行ずつ書かれる。各行を JSON として読み戻した値が、ベクトル登録時の `metadata` になる。上記の例の `api` の先頭チャンクなら、保存内容は次の形である。`<対象コミット>` は実行時の SHA に置き換わる。

```json
{
  "repository": "base-rag-api",
  "commit": "<対象コミット>",
  "kind": "source",
  "path": "app/src/worker.ts",
  "text": "import { Hono } from 'hono'"
}
```

`repository` は対象 Git ルートのディレクトリ名、`path` はそのルートに対する相対パスである。`app/src/worker.ts` のパスと本文を改行でつないだ文字列を `@cf/baai/bge-m3` に渡す。最大 16 件の入力につき同数のベクトルが返り、各ベクトルは 1,024 個の有限数であることを検証する。[Cloudflare REST での埋め込み](../app/scripts/cloudflare.ts) · [登録・検索で共有する検証](../app/src/config.ts)

| Vectorize のフィールド | 作り方 |
| --- | --- |
| `namespace` | その物理インデックス用のチャンク NDJSON を改行込み・出力順で SHA-256 にかけ、先頭 32 桁を使用 |
| `id` | `JSON.stringify([namespace, path, text])` の SHA-256 全 64 桁。再実行時の upsert で同じレコードを指定できる |
| `values` | 上記の埋め込みベクトル。物理インデックスの距離関数は cosine |
| `metadata` | `repository`、`commit`、`kind`、`path`、`text`。Worker が回答用の本文と参照ファイルを復元する |

`ingest()` は対象の既存インデックスについて次元数と距離関数を先に検証し、存在しないインデックスを作成する。ベクトルを最大 512 件ずつ NDJSON に書き、Wrangler の `vectorize upsert` に渡す。たとえば 513 件なら、アップロードは 512 件と 1 件の 2 回になる。[バッチングと upsert](../app/scripts/ingest.ts) · [513 件で境界を確認するテスト](../app/test/ingest.test.ts)

## 登録から公開への切り替え

Vectorize の upsert は非同期である。CLI は各アップロード末尾のベクトル ID を控え、`get_by_ids` に最大 20 件ずつ渡す。それぞれのアップロードの代表 ID が読めることを確認した後、Wrangler がバインディング・参照する namespace・Secrets とともに Worker をデプロイする。未反映の ID は 3 秒間隔で再確認し、インデックスごとに 10 分を目安に打ち切る。[反映確認](../app/scripts/ingest.ts) · [デプロイの呼び出し順](../app/scripts/setup.ts)

| 場面 | 何が起きるか |
| --- | --- |
| 同じチャンク列で再実行 | 同じ namespace と ID に upsert する。埋め込みは再計算する |
| 対象パスやコミットを更新 | チャンク列が変わったインデックスの namespace が変わる。各行に `commit` が入るため、中身が同じファイルでも新しいコミットなら非空の集合は別世代になる |
| 登録または反映確認で中断 | 既に書いたベクトルはリモートに残り得る。Worker のデプロイ段階に達する前なので、公開済み Worker は従来の namespace を参照する。同じ設定で再試行できる |
| 新しい Worker のデプロイが成功 | 新しい設定が指す namespace が検索対象になる。古いベクトル・使わなくなった物理インデックスは保存容量を使い続ける |

## 設定・秘密値・作業ファイルの置き場所

| 場所 | 用途と寿命 |
| --- | --- |
| ルートの `rag.config.json`、または `--config` の JSON | 対象リポジトリ、各範囲、検索先の説明、回答モデルを再現する入力 |
| ルートの `wrangler.jsonc` | `--plan` またはデプロイ成功時に生成されるローカル設定。`AI`、`IDX_*`、`RAG_INDEXES`、回答モデルの変数を含む。`--plan` が算出した namespace の本文をリモートに登録するのは通常のセットアップ |
| `.rag/run-*/` | 1 回の実行専用のチャンク、ベクトル、デプロイ設定、Secrets ファイル。終了処理で削除。ここに生成する設定の `main` も同じ `app/src/worker.ts` を相対パスで指す |
| `.rag/<アカウント ID>/<Worker 名>/api-key` | クライアント用 Bearer キー。入力がなければ初回に生成し、以後同じアカウント・Worker で再利用。所有者のみ読み書き可能 |
| ローカルの Cloudflare 認証 | `CLOUDFLARE_ACCOUNT_ID` と `CLOUDFLARE_API_TOKEN` で登録・デプロイを認証。Worker 上の Cloudflare 呼び出しはサービスバインディングを使う |
| デプロイ先の Worker Secrets | `RAG_API_KEY` と `AI_GATEWAY_API_KEY`。`auto` と `claude` では `ANTHROPIC_API_KEY` も渡す。ローカルで `pnpm dev` を使う際は `.dev.vars` に設定 |

`setup.sh` を別のプロジェクトから呼んでも、生成した設定とキーはテンプレートのルート配下に保存される。旧配置の `src/worker.ts` を指すローカル設定を持つ場合は、以前と同じプロジェクト設定で `./setup.sh --plan`（外部設定なら `--config` も指定）を実行すると、新配置用の `wrangler.jsonc` を生成できる。[セットアップの実装](../app/scripts/setup.ts)

## 拡張するときの起点

- **新しい検索先を加える**場合は設定に `name`、`kind`、対象パス、`description` を追加する。バインディングと Jev の検索先候補はその設定から生成される。[設定の生成](../app/scripts/config.ts) · [検索先判定](../app/src/jev.ts)
- **新しい言語を索引化する**場合は対象拡張子のフィルターと分割器の両方を変更する。構文の境界、同居するテスト、サイズ上限を Git フィクスチャで確認できる。[対象ファイル](../app/scripts/corpus.ts) · [分割器](../app/scripts/chunks.ts) · [テスト](../app/test/corpus.test.ts)
- **埋め込みモデルを変更する**場合は登録時と質問時のモデル・次元をそろえて再登録する。namespace はチャンク列から計算するため、同じ入力でモデルだけ変える場合に旧ベクトルを並行利用するには別の物理インデックスが必要になる。[モデルと次元](../app/src/config.ts)
- **検索品質や回答を改善する**場合は、まず API が返した `indexes` と `sources` が期待どおりか確認する。検索先判定、候補の取得、再ランキング、根拠判定、回答生成のどこが影響したかを順に追える。[Hono RAG API の実装ガイド](./rag-api.md)
