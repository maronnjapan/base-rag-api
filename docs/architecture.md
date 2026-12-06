# 全体構成とデータ登録

このリポジトリは [SPEC.md](../SPEC.md) の実装である。
SPEC の各節のサンプルコードを 1 ファイルずつに対応させ、対象ごとに変わる値だけを `rag.config.ts` に集めている。

使い方は [README](../README.md)、`POST /rag` の処理は [Hono RAG API の処理とテスト例](./rag-api.md) にある。

## 実行場所とデータの流れ

```mermaid
flowchart TD
    subgraph Local["手元のマシン"]
        Files["root 配下のファイル"]
        Scripts["登録スクリプト"]
        Files -->|"include に一致するファイル"| Scripts
    end
    subgraph CF["Cloudflare"]
        AI["Workers AI"]
        DB["Vectorize Index"]
        W["Worker"]
    end
    Scripts -->|"チャンクの Embedding"| AI
    Scripts -->|"wrangler vectorize upsert"| DB
    Client["API の利用者"] -->|"POST /rag"| W
    W -->|"質問の Embedding、Rerank、回答生成"| AI
    W -->|"検索"| DB
    W -->|"検索先、充足度、難易度の判定"| Jev["Jev（Vercel AI Gateway）"]
    W -->|"難易度が高い質問の回答生成"| Claude["Claude（Anthropic API）"]
```

手元のマシンが動くのは登録のときだけである。
Worker はチャンクの本文を Vectorize の metadata から読むので、検索のときに元のファイルを必要としない。

## ファイルの配置と SPEC の対応

`app/scripts/` は手元のマシンで、`app/src/` は Workers 上で動く。

| ファイル | SPEC | 役割 |
| --- | --- | --- |
| `rag.config.ts` | | 対象ごとに変わる設定 |
| `setup.sh`、`app/scripts/setup.ts` | §10 | 依存の導入、`wrangler.jsonc` の生成、Vectorize Index の作成 |
| `app/scripts/config.ts` | §10、§33 | 設定の型と、`wrangler.jsonc` の内容 |
| `app/scripts/classify.ts` | §11 | ファイルのパスから Index を決める既定の規則 |
| `app/scripts/split-code.ts` | §12 | JavaScript と TypeScript の AST による分割 |
| `app/scripts/split-docs.ts` | §13 | Markdown と MDX の AST による分割 |
| `app/scripts/split.ts` | §14 | ファイルの収集と、チャンクへの分割 |
| `app/scripts/cloudflare.ts` | §15 | Workers AI の Embedding の呼び出し |
| `app/scripts/index.ts` | §16 | Embedding と NDJSON の出力 |
| `app/scripts/upload.ts` | §17 | Vectorize への登録 |
| `app/src/config.ts` | §18 | モデル名、検索件数、判定の閾値 |
| `app/src/jev.ts` | §19 | Jev の呼び出し |
| `app/src/router.ts` | §20 | 検索先の判定 |
| `app/src/search.ts` | §21 | 質問の Embedding と Vectorize の検索 |
| `app/src/rerank.ts` | §22 | 重複の排除と Rerank |
| `app/src/assess.ts` | §23 | 充足度と難易度の判定 |
| `app/src/llm.ts` | §25 | 回答生成モデルの呼び出し |
| `app/src/rag.ts` | §24、§26 | 処理全体の順序と、回答生成モデルの選択 |
| `app/src/auth.ts`、`app/src/worker.ts` | §27 | 認可の判定と HTTP の入口 |
| `app/test/` | | 登録スクリプトと API のテスト |

## 設定から決まる名前

Worker と Vectorize の名前は、`rag.config.ts` の `name` と `indexes` のキーから決まる。
同梱の設定は `name` が `oss`、Index が `docs`、`source`、`tests` なので、SPEC と同じ名前になる。

| 決まるもの | 規則 | `docs` の場合 |
| --- | --- | --- |
| Worker 名 | `<name>-rag` | `oss-rag` |
| Vectorize Index 名 | `<name>-<Index 名>` | `oss-docs` |
| Worker のバインディング名 | Index 名を大文字にし、`-` を `_` に置き換える | `DOCS` |
| NDJSON の出力先 | `data/<Index 名>.ndjson` | `data/docs.ndjson` |

`setup.sh` はこれらを `wrangler.jsonc` に書き出す。
Index の一覧は `vars.RAG_INDEXES` に入り、Worker はそこから Index 名、バインディング名、Jev への問いを読む。
このため、Index の追加や名前の変更で `app/src/` を書き換える必要はない。

## ファイルがベクトルになるまで

`pnpm run index` は次の順に処理する。

1. **収集**：`root` の配下から、`include` に一致し `exclude` に一致しない通常のファイルを集める。シンボリックリンクはたどらない。本文は常にディレクトリ上の現在のファイルから読む。
2. **分類**：`classify` にファイルの相対パスを渡し、保存先の Index を決める。同梱の規則は `.md` と `.mdx` を `docs`、テスト用のディレクトリと `*.test.*`、`*.spec.*` を `tests`、残りを `source` にする。
3. **構造による分割**：`.md` と `.mdx` は見出しごと、JavaScript と TypeScript はトップレベルの宣言ごとに切る。1800 文字を超えるクラスはメンバーごとに切り、クラス名のコメントを付ける。それ以外の拡張子はこの段階では切らない。
4. **文字数による分割**：1800 文字を超える区間を、200 文字の重なりを持たせて切る。
5. **Embedding**：`パス + 改行 + 本文` を 16 件ずつ `@cf/baai/bge-m3` に渡す。
6. **出力**：Index の Embedding がすべて終わったら、その Index の NDJSON に 1 行 1 ベクトルで書き出す。

`pnpm run upload` は、空でない NDJSON を `wrangler vectorize upsert` で登録する。

1 行のベクトルは次のフィールドを持つ。

| フィールド | 内容 |
| --- | --- |
| `id` | `[repository, path, text]` を JSON にした文字列の SHA-256。同じファイルの同じ本文は同じ ID になる |
| `values` | 1024 次元のベクトル |
| `metadata.repository` | `root` のディレクトリ名 |
| `metadata.commit` | `root` が Git リポジトリのときの `HEAD` の SHA。それ以外のディレクトリでは付かない |
| `metadata.kind` | 保存先の Index 名 |
| `metadata.path` | `root` からの相対パス |
| `metadata.text` | チャンクの本文 |

`commit` は出典の目印である。
未コミットの変更があるファイルでは、登録された本文とその commit の内容は一致しない。

Vectorize は metadata を 1 ベクトルあたり 10 KiB までしか保存できない。
この上限を超えるチャンクがあると、`pnpm run index` は Embedding を始める前に、ファイルのパスを示して停止する。

## 生成されるファイルと秘密値の置き場所

次のファイルはすべてこのディレクトリの直下に置かれ、Git では管理しない。

| ファイル | 作る処理 | 内容 |
| --- | --- | --- |
| `wrangler.jsonc` | `setup.sh` | Worker 名、バインディング、`vars` |
| `data/<Index 名>.ndjson` | `pnpm run index` | 登録するベクトル |
| `.env` | `setup.sh` が雛形を作る | 登録スクリプトが Workers AI を呼ぶための認証情報 |
| `.dev.vars` | `setup.sh` が雛形を作る | `wrangler dev` で動かす Worker の秘密値 |

本番の Worker の秘密値は `wrangler secret put` で Cloudflare に登録する。
API キーを `wrangler.jsonc` の `vars` やソースコードに書くことはない。

## SPEC のサンプルコードから変えた点

処理の内容と順序は SPEC のままである。
サンプルコードと異なる点は次のとおりである。

| 対象 | SPEC のサンプル | この実装 | 理由 |
| --- | --- | --- | --- |
| 言語と配置 | JavaScript。`src/` と `scripts/` | TypeScript。`app/src/` と `app/scripts/` | 型検査を使うため。Node.js 22.18 以降は TypeScript をそのまま実行できる |
| HTTP の入口 | `fetch` ハンドラー | Hono | 認可の判定関数を差し替えられる形にするため |
| 対象ごとの値 | 各ファイルに固定 | `rag.config.ts` に集約し、`wrangler.jsonc` は生成して Git では管理しない | 別の対象に使うときの変更を 1 ファイルにするため |
| ファイルの列挙 | `git ls-files` | ディレクトリに対する glob | Git で管理していないディレクトリも対象にするため |
| 拡張子の大文字と小文字 | 区別しない | Linux では区別し、macOS と Windows では区別しない | Node.js の glob の仕様による |
| シンボリックリンク | リンク先を読む | リンクと、その先にあるファイルを読まない | `root` の外にあるファイルを登録しないため |
| `commit` | 必須 | `root` が Git リポジトリのときだけ記録 | Git で管理していないディレクトリも対象にするため |
| ID に使うリポジトリ名 | コマンドの引数に書いたパス | `root` のディレクトリ名 | パスの書き方によって ID が変わらないようにするため |
| 同じ ID のチャンク | すべて Embedding し、登録時に 1 件になる | Embedding の前に 1 件にまとめる | 同じ本文を 2 回 Embedding しないため |
| 分割器の選択 | 分類結果で選ぶ | 拡張子で選ぶ | `classify` を差し替えても正しい分割器を使うため |
| 解釈できない MDX | 登録全体が止まる | Markdown として分割する | 1 ファイルのために登録を止めないため |
| metadata の検査 | Embedding の後 | Embedding の前 | 失敗する登録に Embedding の料金を使わないため |
| `.env` の変数名 | `CF_ACCOUNT_ID`、`CF_API_TOKEN` | `WORKERS_AI_ACCOUNT_ID`、`WORKERS_AI_API_TOKEN` | 下記 |
| モデル名と `LLM_MODE` | ローカルでは `.dev.vars` | 常に `wrangler.jsonc` の `vars` | 同じ値を 2 か所に書かないため |
| `setup.sh` | 初回だけ実行する | 再実行できる | 設定の変更を `wrangler.jsonc` に反映するため |
| 登録のコマンド | `node scripts/index.mjs <ディレクトリ>` と `bash scripts/upload.sh` | `pnpm run index` と `pnpm run upload` | 対象のディレクトリと Index 名を設定から読むため |
| 認可 | ハンドラー内で API キーを比較 | 差し替えられる判定関数。比較はタイミングセーフで、401 に `WWW-Authenticate` を付ける | 認可の方式を後から変えるため |
| JSON として読めない本文 | 500 | 400 | 利用者側の誤りであるため |
| 404 の本文 | `Not found` | Hono の既定の応答 | Hono に任せるため |
| Rerank のスコア | 候補に持たせる | 持たせない | 使う処理が無いため |
| Workers AI が本文の無い回答を返したとき | `answer` の無い応答を 200 で返す | 500 | 本文の無い回答を成功として返さないため |

`.env` の変数名を変えたのは、Wrangler がプロジェクト直下の `.env` を読むからである。
Wrangler は `CF_API_TOKEN` を自身の API トークン（`CLOUDFLARE_API_TOKEN` の旧名）として扱う。
SPEC の名前のままにすると、Wrangler は `wrangler login` の認証ではなく、Workers AI の権限しか持たないトークンで Vectorize の操作やデプロイを試みることになる。

glob による列挙は `.gitignore` を参照しない。
また、名前がドットで始まるディレクトリは既定の `include` に一致しない。
Hono のリポジトリでは、SPEC の列挙との差は `.github/pull_request_template.md` の 1 ファイルだった。

## 最小実装のままにしている点

SPEC §57 が本番運用の前に追加するとしている項目は、この実装にも入っていない。
利用時に影響が出やすいものは次のとおりである。

- ファイルの変更や削除で不要になったチャンクは Vectorize に残る（§49）。残したくないときは Index を作り直す。
- Embedding API の呼び出しに再試行は無い。途中で失敗したときは `pnpm run index` を最初からやり直す。
- 充足度の判定、Rerank、回答生成が失敗したときは、代わりの手段に切り替えずにエラーを返す（§38）。
