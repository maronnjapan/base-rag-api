# base-rag-api

指定したディレクトリにあるファイルの内容をもとに、質問へ回答する HTTP API の実装です。
質問を受け取ると、質問に関係する文章をファイルの中から検索し、見つかった文章を LLM（大規模言語モデル）に渡して回答を生成させます。
検索した文章を LLM に渡して回答させるこの方式は、RAG（Retrieval-Augmented Generation）と呼ばれます。

この README は、TypeScript、Node.js、HTTP、JSON、Git、シェルを使ったことがある読者に向けて書いています。
それ以外の用語は、初めて使う箇所で説明します。

[SPEC.md](./SPEC.md) は、この実装のもとになった設計書です。
文中の「SPEC §10」のような表記は、SPEC.md の節の番号を指します。
SPEC.md を読んでいなくても、この README の手順は実行できます。

## 登録と回答の 2 つの処理

この実装の処理は、**登録**と**回答**の 2 つに分かれます。

登録は、ファイルの内容を検索できる形で保存する処理です。
手元のマシンでコマンドを実行して行います。

1. 設定ファイルで指定したディレクトリから、設定ファイルで指定したパターンに一致するファイルを集める。
2. 各ファイルの内容を、1800 文字以内の文章に分割する。
   分割した 1 つの文章を**チャンク**と呼ぶ。
3. 各チャンクを、AI モデルで**ベクトル**に変換する。
   ベクトルは、文章の意味を表す数値の配列である。
   2 つのベクトルの近さは計算で求められ、意味が近い文章のベクトルどうしは近くなる。
   文章をベクトルに変換する処理を **Embedding** と呼ぶ。
4. チャンクの本文とベクトルの組を、ベクトル検索用のデータベースに保存する。
   保存先は、文書、ソースコード、テストコードのような、ファイルの種類ごとに分かれている。
   保存先の 1 つ 1 つを **Index** と呼ぶ。

回答は、質問を受け取って回答を返す処理です。
Cloudflare のサーバーで動くプログラムが、HTTP リクエストを受け取るたびに行います。

1. 質問の内容から、検索する Index を選ぶ。
2. 質問を、登録のときと同じ AI モデルでベクトルに変換する。
3. 選んだ Index から、質問のベクトルに近いベクトルを持つチャンクを取り出す。
4. 取り出したチャンクを、質問との関連が強い順に並べ替えて上位 6 件を残す。
   この並べ替えを **Rerank** と呼ぶ。
5. 残したチャンクだけで質問に答えられるかを判定する。
   答えられないと判定したときは、まだ検索していない Index も検索し、4 と 5 をもう一度行う。
6. 答えられると判定したときは、質問とチャンクを LLM に渡して回答を生成させる。
   LLM は、回答に必要な推論の難易度に応じて 2 種類から選ぶ。
   答えられないと判定したままのときは、回答を生成せず、資料が不足していることを伝える文を回答にする。
7. 回答と、LLM に渡したチャンクのもとになったファイルのパスを、JSON で返す。

この実装は、次のサービスとツールを使います。

| 名前 | 説明 | この実装での用途 |
| --- | --- | --- |
| Cloudflare Workers | プログラムを Cloudflare のサーバーで実行するサービス。このサービスで動くプログラムを **Worker** と呼ぶ | 回答の処理を Worker として実行する |
| Vectorize | Cloudflare のベクトルデータベース | Index を置き、ベクトルの保存と検索を行う |
| Workers AI | Cloudflare が提供する、AI モデルの実行サービス | Embedding、Rerank、回答の生成 |
| Wrangler | Cloudflare のコマンドラインツール | Index の作成、ベクトルの保存、Worker の起動とデプロイ |
| Jev | TypeSafe AI の判定用モデル。問いに対して確率か選択肢を返し、文章は生成しない | 検索する Index の選択、チャンクだけで質問に答えられるかの判定、回答に必要な推論の難易度の判定 |
| Vercel AI Gateway | 複数の事業者の AI モデルを 1 つの API から呼び出せるサービス | Jev の呼び出し |
| Claude | Anthropic の LLM | 難易度が高いと判定した質問への回答の生成 |
| Hono | Web フレームワーク | Worker での HTTP リクエストの処理 |

Hono という名前は、この README に 2 つの役割で現れます。
1 つは、上の表にある、Worker が使うライブラリです。
もう 1 つは、検索の対象にするファイルの例です。
SPEC が Hono のリポジトリを例に使っているので、このリポジトリに入っている設定ファイルも、Hono のリポジトリを検索の対象にしています。
2 つの役割のあいだに依存関係は無く、検索の対象を別のディレクトリに変えても、Worker は Hono を使い続けます。

以降、このリポジトリに入っている設定ファイルの内容を、同梱の設定と呼びます。

実装の詳しい説明は、次の 2 つの文書にあります。

- [全体構成とデータ登録](./docs/architecture.md)：ファイルの配置、設定から生成されるもの、登録の処理の詳細
- [Hono RAG API の処理とテスト例](./docs/rag-api.md)：回答の処理の詳細、API の実行を許可するかどうかの判定、応答の形式、テスト

## 必要なもの

| 必要なもの | 用途と条件 |
| --- | --- |
| Node.js 22.18 以降 | 登録のコマンドと Wrangler の実行 |
| pnpm | 依存パッケージのインストールと、コマンドの実行 |
| Git | このリポジトリと、検索の対象の例にする Hono のリポジトリの取得 |
| Bash | セットアップのスクリプト `setup.sh` の実行。Windows では WSL か Git Bash を使う |
| Cloudflare のアカウント | Workers、Vectorize、Workers AI の利用。SPEC は Workers Paid プランの契約を前提にしている |
| Vercel AI Gateway の API キー | Jev の呼び出し |
| Anthropic の API キー | Claude での回答の生成。常に Workers AI で回答を生成する設定にするときは要らない |

## 設定ファイル rag.config.ts の項目

検索の対象ごとに変える値は、リポジトリの直下にある設定ファイル `rag.config.ts` に書きます。
同梱の設定は、`repositories/hono` に置いた Hono のリポジトリを検索の対象にします。
同梱の設定のまま試す場合は、この節を読み飛ばして次の節に進めます。

`include` と `exclude` という項目は、**glob** で書きます。
glob は、記号を使ってファイルのパスの集合を表す書き方です。
`*` は `/` を含まない任意の文字列に、`**` は 0 個以上のディレクトリに、`{a,b}` は `a` か `b` に一致します。
たとえば `docs/**/*.md` は、`docs` ディレクトリの配下にある、拡張子が `md` のファイルを表します。

| 項目 | 内容 | 同梱の設定の値 |
| --- | --- | --- |
| `name` | プロジェクト名。Worker の名前と、Vectorize に作る Index の名前に使う | `oss` |
| `root` | 収集元のディレクトリ。絶対パスか、`rag.config.ts` があるディレクトリからの相対パスで書く | `repositories/hono` |
| `include` | 収集するファイルを表す glob の配列。`root` からの相対パスと照合する | `**/*.{md,mdx,ts,tsx,js,jsx,mts,cts,mjs,cjs}` |
| `exclude` | 収集しないファイルを表す glob の配列。`include` に一致したファイルも、`exclude` に一致すれば収集しない | `**/{node_modules,dist,build,vendor}/**` と `**/*.min.js` |
| `indexes` | Index の一覧。キーが Index の名前で、値は、その Index を検索する必要があるかを Jev に判定させる問いの文 | `docs`、`source`、`tests` の 3 つ |
| `classify` | ファイルの `root` からの相対パスを受け取り、そのファイルのチャンクを保存する Index の名前を返す関数。`undefined` を返したファイルは登録しない | `app/scripts/classify.ts` の関数 |
| `llm.mode` | 回答を生成するサービスの選び方。`auto` は、Jev が難易度を高いと判定した質問だけ Claude を使い、ほかの質問には Workers AI を使う。`cloudflare` は常に Workers AI を、`claude` は常に Claude を使う | `auto` |
| `llm.cloudflare` | Workers AI で回答を生成するときのモデル名 | `@cf/openai/gpt-oss-20b` |
| `llm.claude` | Claude で回答を生成するときのモデル名 | `claude-sonnet-4-6` |

以降、`indexes` のキー（同梱の設定では `docs`、`source`、`tests`）を **Index 名**と呼びます。
Worker の名前と、Vectorize に作る Index の名前は、`name` と Index 名から決まります。

| 決まるもの | 規則 | 同梱の設定の場合 |
| --- | --- | --- |
| Worker の名前 | `<name>-rag` | `oss-rag` |
| Vectorize に作る Index の名前 | `<name>-<Index 名>` | `oss-docs`、`oss-source`、`oss-tests` |

同梱の `classify` は、次の規則を上から順に調べ、最初に当てはまった Index 名を返します。
大文字と小文字は区別しません。

| 順 | 条件 | 返す Index 名 |
| --- | --- | --- |
| 1 | パスが `.md` か `.mdx` で終わる | `docs` |
| 2 | パスの途中に、`__tests__`、`test`、`tests`、`spec`、`specs`、`__snapshots__` のいずれかの名前のディレクトリがある | `tests` |
| 3 | ファイル名が `.test.<拡張子>` か `.spec.<拡張子>` で終わる | `tests` |
| 4 | 1 から 3 のどれにも当てはまらない | `source` |

ファイルの収集と分割には、次の規則があります。

- `.gitignore` を参照しない。
  Git が無視しているファイルも、`include` に一致して `exclude` に一致しなければ集める。
  ビルドの生成物を置くディレクトリは、`exclude` に書く。
- 名前がドットで始まるファイルとディレクトリは、`*` と `**` に一致しない。
  集めるには、`.github/**/*.md` のように、ドットで始まる名前をパターンに書く。
- glob の大文字と小文字は、Linux では区別し、macOS と Windows では区別しない。
  Linux では、`README.MD` は `**/*.md` に一致しない。
- シンボリックリンクは集めない。
  途中のディレクトリがシンボリックリンクであるファイルも集めない。
- `.md` と `.mdx` のファイルは見出しごとに、JavaScript と TypeScript のファイルは最上位の文（関数宣言やクラス宣言）ごとに区切ってから、1800 文字以内に分割する。
  それ以外の拡張子のファイルは、文字数だけで分割する。

設定を書き換えたあとは、次の節の手順 2 の `./setup.sh` を実行します。
`setup.sh` は、設定から Wrangler の設定ファイルを作り直し、まだ無い Index を Vectorize に作成します。

## セットアップからデプロイまで

### 1. 検索の対象にするファイルを置く

同梱の設定のまま試す場合は、このリポジトリを取得し、その中の `repositories/hono` に Hono のリポジトリを取得します。

```bash
git clone https://github.com/maronnjapan/base-rag-api.git
cd base-rag-api
git clone https://github.com/honojs/hono.git repositories/hono
```

別のディレクトリを対象にする場合は、Hono のリポジトリを取得する代わりに、前の節に従って `rag.config.ts` の項目を書き換えます。

### 2. セットアップを実行する

```bash
./setup.sh
```

`setup.sh` は、次の処理を上から順に実行します。
途中の処理が失敗すると、後続の処理を実行せずに終了します。

1. 依存パッケージをインストールする。
2. Wrangler が Cloudflare にログインしているかを調べ、ログインしていなければ `wrangler login` を実行する。
   `wrangler login` はブラウザーを開き、Cloudflare のアカウントの操作を Wrangler に許可するかを尋ねる。
3. `rag.config.ts` を読み、Wrangler の設定ファイル `wrangler.jsonc` を書き出す。
   `wrangler.jsonc` には、Worker の名前と、Worker から Workers AI と Vectorize の各 Index に接続するための指定が入る。
4. 設定にある Index のうち、Vectorize にまだ無いものを作成する。
   同梱の設定では、`oss-docs`、`oss-source`、`oss-tests` の 3 つを作成する。
5. `.env` と `.dev.vars` という 2 つのファイルが無ければ、作成する。
   この 2 つは、次の手順で秘密の値を書くファイルである。

`setup.sh` は、何度実行しても構いません。
再実行すると、`wrangler.jsonc` は現在の `rag.config.ts` の内容で上書きされます。
すでにある Index、`.env`、`.dev.vars` は変更されません。

### 3. 秘密の値を書く

`.env` は、手順 4 で実行する登録のコマンドが読むファイルです。
登録のコマンドは、ここに書いた値を使って Workers AI を呼びます。

| 変数 | 書く値 |
| --- | --- |
| `WORKERS_AI_ACCOUNT_ID` | Cloudflare のアカウント ID。`pnpm exec wrangler whoami` が表示する |
| `WORKERS_AI_API_TOKEN` | Cloudflare のダッシュボードで作成する API トークン。Workers AI のモデルを実行する権限を持つトークンを作成する |

`.dev.vars` は、Worker を手元のマシンで起動するコマンド（手順 5 の `wrangler dev`）が読むファイルです。
ここに書いた値は、起動した Worker に渡されます。

| 変数 | 書く値 |
| --- | --- |
| `AI_GATEWAY_API_KEY` | Vercel AI Gateway の API キー |
| `ANTHROPIC_API_KEY` | Anthropic の API キー。`llm.mode` が `cloudflare` のときは、空のままでよい |
| `RAG_API_KEY` | API の利用者が送る API キー。`setup.sh` がランダムな値を書き込んでいるので、書き換えなくてよい |

Index の作成、ベクトルの保存、Worker のデプロイは、Wrangler が行います。
Wrangler は、`.env` の API トークンではなく、手順 2 の `wrangler login` で得た認証を使います。

### 4. ファイルを登録する

```bash
pnpm run index
pnpm run upload
```

`pnpm run index` は、`rag.config.ts` に従ってファイルを集め、チャンクに分割し、各チャンクを Workers AI で Embedding します。
結果は、Index ごとのファイルに書き出します。
同梱の設定では、`data/docs.ndjson`、`data/source.ndjson`、`data/tests.ndjson` の 3 つです。
1 つのファイルを書き出すたびに、その Index のチャンクの件数を表示します。
2026 年 12 月時点の Hono のリポジトリを対象にすると、件数は次のようになります。

```text
docs: 96 chunks
source: 2878 chunks
tests: 2289 chunks
```

`pnpm run upload` は、書き出したファイルにあるベクトルを、Wrangler を使って Vectorize の各 Index に保存します。
各ベクトルには、収集元のディレクトリ名、ファイルのパス、チャンクの本文の 3 つから計算した ID が付いています。
同じ ID のベクトルが Index にあれば置き換え、無ければ追加します。

Vectorize は、`pnpm run upload` が終了した時点では、受け取ったベクトルの Index への書き込みを終えていないことがあります。
このため、コマンドが終了した直後は、保存したチャンクがまだ検索の結果に現れないことがあります。
次のコマンドは、`oss-docs` に書き込み済みのベクトルの件数を `vectorCount` として表示します。

```bash
pnpm exec wrangler vectorize info oss-docs
```

### 5. 手元のマシンで Worker を起動する

```bash
pnpm exec wrangler dev
```

`wrangler dev` は、Worker を手元のマシンで起動し、`http://localhost:8787` でリクエストを受け付けます。
Worker のコードは手元のマシンで動きますが、Workers AI と Vectorize の呼び出しは、Cloudflare 上のサービスに送られます。
`wrangler.jsonc` で、この 2 つのサービスへの接続に `remote: true` を指定しているからです。
したがって、起動した Worker が検索するのは、手順 4 で Vectorize に保存したベクトルです。

次のコマンドで質問を送ります。
`<RAG_API_KEY の値>` は、`.dev.vars` の `RAG_API_KEY` の値に置き換えます。

```bash
curl -X POST http://localhost:8787/rag \
  -H "Authorization: Bearer <RAG_API_KEY の値>" \
  -H "Content-Type: application/json" \
  -d '{"query":"ミドルウェアの内部実装を教えて"}'
```

### 6. Cloudflare にデプロイする

Cloudflare にデプロイした Worker は、`.dev.vars` を読みません。
デプロイした Worker に渡す秘密の値は、次の 3 つのコマンドで Cloudflare に登録します。
各コマンドは値の入力を求めるので、`.dev.vars` に書いた値を入力します。

```bash
pnpm exec wrangler secret put AI_GATEWAY_API_KEY
pnpm exec wrangler secret put ANTHROPIC_API_KEY
pnpm exec wrangler secret put RAG_API_KEY
```

`llm.mode` が `cloudflare` のときは、Worker は Claude を呼ばないので、2 つ目のコマンドは要りません。
Worker がまだ Cloudflare に無い状態でこれらのコマンドを実行すると、Wrangler は、その名前の Worker を作成して値を登録するかを尋ねます。

続いて、次のコマンドで Worker をデプロイします。

```bash
pnpm exec wrangler deploy
```

デプロイした Worker は、チャンクの本文を Vectorize から読み、手元のマシンにあるファイルを読みません。
このため、手元のマシンを停止していても、Worker は回答を返します。

## API の呼び出し方

Worker が処理するリクエストは、`POST /rag` だけです。
`Authorization` ヘッダーに `Bearer <RAG_API_KEY の値>` を付け、本文の JSON の `query` に質問を書きます。
`query` は、空白以外の文字を含む、4000 文字以下の文字列でなければなりません。

回答を生成できたとき、Worker は次の形の JSON を HTTP 200 で返します。

```json
{
  "answer": "ミドルウェアは登録された順序で実行されます。[1][2]",
  "provider": "claude",
  "complexity": "high",
  "indexes": ["source", "tests"],
  "sources": [
    { "ref": 1, "path": "src/compose.ts", "commit": "git-commit-sha", "kind": "source" },
    { "ref": 2, "path": "src/compose.test.ts", "commit": "git-commit-sha", "kind": "tests" }
  ]
}
```

この JSON は SPEC §27 に載っている形式の例で、実際の応答の内容ではありません。

| フィールド | 内容 |
| --- | --- |
| `answer` | 回答の文。文中の `[1]` のような番号は、LLM が根拠として示した番号で、`sources` の `ref` と同じ番号である |
| `provider` | 回答を生成したサービス。Workers AI なら `cloudflare`、Claude なら `claude` |
| `complexity` | Jev が判定した難易度。`low`、`medium`、`high` のいずれか |
| `indexes` | 検索した Index の Index 名 |
| `sources` | Rerank で残したチャンクの一覧。回答を生成したときは、LLM に渡したチャンクの一覧と同じである。`ref` は 1 から始まる Rerank の順位、`path` はファイルのパス、`kind` は Index 名、`commit` は登録した時点のコミットの SHA。`commit` は、収集元のディレクトリが Git リポジトリのときだけ入る |

検索したチャンクだけでは質問に答えられないと判定したとき、Worker は回答を生成しません。
このときは、`answer` が `回答に必要な資料が不足しています。` で、`provider` と `complexity` の無い JSON を、HTTP 200 で返します。
`indexes` と `sources` は、回答を生成できたときと同じ形で入ります。

失敗したときの応答は次のとおりです。
Worker は、表の上の行から順に条件を調べ、最初に当てはまった行の応答を返します。

| HTTP ステータス | 条件 |
| --- | --- |
| 404 | メソッドが `POST` でない、またはパスが `/rag` でない |
| 401 | `Authorization` ヘッダーが無い、または値が `Bearer <RAG_API_KEY の値>` と一致しない。Worker に `RAG_API_KEY` が渡されていないときは、すべてのリクエストがこの行に当てはまる |
| 400 | 本文が JSON として読めない。または、`query` が、空白以外の文字を含む 4000 文字以下の文字列でない |
| 500 | 回答の処理の途中で、モデルの呼び出しか Vectorize の検索が失敗した |

## 別のプロジェクトに組み込む

このリポジトリのディレクトリを別のプロジェクトの中にコピーし、`rag.config.ts` を書き換えると、そのプロジェクトのファイルを検索の対象にできます。
次の例は、対象のプロジェクトの `tools/rag/` にこのディレクトリを置いた場合の `rag.config.ts` です。

```ts
import { defineConfig } from './app/scripts/config.ts'

export default defineConfig({
  name: 'shop',
  root: '../..',
  include: ['**/*.md', 'api/**/*.py', 'web/src/**/*.{ts,tsx}'],
  exclude: ['tools/rag/**', '**/{node_modules,dist}/**', '**/migrations/**'],
  indexes: {
    guides: '導入手順、設定、利用方法を確認する必要があるか？',
    api: '注文 API の内部実装やデータ構造を確認する必要があるか？',
    web: '画面の実装や表示条件を確認する必要があるか？',
  },
  classify: path => path.endsWith('.md') ? 'guides' : path.startsWith('api/') ? 'api' : 'web',
  llm: { mode: 'cloudflare', cloudflare: '@cf/openai/gpt-oss-120b', claude: 'claude-sonnet-4-6' },
})
```

この設定の意味は次のとおりです。

- `root` の `../..` は、`tools/rag/` から 2 つ上のディレクトリ、つまり対象のプロジェクトの直下を指す。
- `include` は、任意の深さのディレクトリにある Markdown のファイル、`api` の配下の Python のファイル、`web/src` の配下の TypeScript のファイルを集める。
- `exclude` の `tools/rag/**` は、`tools/rag/` にコピーしたこのリポジトリの Markdown のファイル（この README と `docs/` の文書）を集めないための指定である。
- Worker の名前は `shop-rag` に、Vectorize に作る Index の名前は `shop-guides`、`shop-api`、`shop-web` になる。
- Python のファイルは、文字数だけで分割する。

`rag.config.ts` を書き換えたあとの手順は、「セットアップからデプロイまで」の手順 2 以降と同じです。

`classify` が `indexes` に無い名前を返すと、`pnpm run index` はエラーを表示して終了します。
この例のように、`classify` の中に Index 名を文字列で直接書いている場合は、型検査のコマンド `pnpm check` も、設定の誤りを報告します。
報告するのは、`classify` が返す名前の集合と、`indexes` のキーの集合が一致しない設定です。

## API の実行を許可する判定を変える

Worker は、リクエストごとに、API の実行を許可するかどうかを 1 つの関数に判定させます。
この関数を**認可の判定関数**と呼びます。
認可の判定関数は、リクエストと、Worker に渡された設定値と秘密の値を受け取ります。
許可するなら `true` を、拒否するなら利用者へ返す HTTP 応答を返します。

Worker は、`POST /rag` のリクエストを受け取ると、最初に認可の判定関数を呼びます。
戻り値が `true` のときだけ、本文の検証と回答の処理に進みます。
`true` でないときは、戻り値の HTTP 応答を利用者に返し、後続の処理を実行しません。

どの関数を認可の判定関数にするかは、`app/src/worker.ts` の最後の行で決まります。

```ts
// app/src/worker.ts
export default createApp(apiKey)
```

`createApp` は、引数に受け取った関数を認可の判定関数として使う Worker を作ります。
同梱の `apiKey`（`app/src/auth.ts`）は、`Authorization` ヘッダーの値が `Bearer <RAG_API_KEY の値>` と一致するリクエストを許可します。

この行の `apiKey` を別の関数に書き換えると、Worker が呼ぶ認可の判定関数がその関数になります。
`createApp` の中のコードは、引数に受け取った関数を呼び、`apiKey` という名前を使っていないからです。
その結果、書き換えたあとの関数が `true` を返したリクエストだけが、回答の処理に進みます。

認可の判定関数は、リクエストの HTTP メソッド、URL、すべてのヘッダーを読めます。
このため、API キーの比較より複雑な検証も、認可の判定関数の中に書けます。
たとえば DPoP（RFC 9449）は、アクセストークン（API を呼び出す権限を表す文字列）を使えるクライアントを、特定の秘密鍵を持つクライアントに限る方式です。
クライアントは、リクエストごとに、その秘密鍵で作った署名を `DPoP` ヘッダーで送ります。
サーバーがこの署名を検証するので、アクセストークンを盗んだだけの第三者は、API を呼び出せません。
DPoP の検証に使う入力は、HTTP メソッド、URL、`Authorization` ヘッダー、`DPoP` ヘッダーです。
認可の判定関数はこのすべてを読めるので、DPoP の検証を認可の判定関数として書けます。
関数の書き方と例は、[認可の判定を変える仕組み](./docs/rag-api.md#認可の判定を変える仕組み) にあります。

## 登録し直すときの注意

`pnpm run index` と `pnpm run upload` を再実行したときの動作は、チャンクごとに次のように分かれます。

- 前回と同じファイルの同じ本文から作ったチャンクは、前回と同じ ID になり、Vectorize にあるベクトルを置き換える。
  ID を、収集元のディレクトリ名、ファイルのパス、チャンクの本文の 3 つから計算しているからである。
- ファイルの変更によって本文が変わったチャンクは、新しい ID で追加される。
  変更前の本文から作ったチャンクは、Vectorize から削除されずに残る。
- 削除したファイルから作ったチャンクも、Vectorize から削除されずに残る。

変更前のチャンクと、削除したファイルのチャンクが残るのは、登録の処理がベクトルの追加と置き換えだけを行い、削除を行わないからです。
SPEC §49 は、不要になったチャンクの削除を、未実装の項目として挙げています。
残ったチャンクを取り除くには、次のコマンドで Index を削除して作り直し、登録し直します。
Index を削除してから、登録し直したベクトルが検索の結果に現れるまでのあいだ、Worker はその Index からチャンクを取り出せません。

```bash
pnpm exec wrangler vectorize delete oss-docs
pnpm exec wrangler vectorize delete oss-source
pnpm exec wrangler vectorize delete oss-tests
./setup.sh
pnpm run index
pnpm run upload
```

## 外部のサービスに送られるデータ

| 処理 | 送り先 | 送るデータ |
| --- | --- | --- |
| 登録の Embedding | Workers AI | チャンクのパスと本文 |
| 登録の保存 | Vectorize | チャンクのパス、本文、ベクトル、Index 名、収集元のディレクトリ名、コミットの SHA |
| 検索する Index の選択 | Jev（Vercel AI Gateway 経由） | 質問、Index 名、`rag.config.ts` の `indexes` に書いた問いの文 |
| 質問の Embedding | Workers AI | 質問 |
| 検索 | Vectorize | 質問のベクトル |
| Rerank | Workers AI | 質問と、検索で取り出したチャンクのパスと本文 |
| チャンクだけで質問に答えられるかの判定と、難易度の判定 | Jev（Vercel AI Gateway 経由） | 質問と、Rerank で残したチャンクのパス、本文、Index 名、収集元のディレクトリ名、コミットの SHA |
| 回答の生成 | Workers AI または Claude（Anthropic の API） | 質問と、Rerank で残したチャンクのパス、本文、Index 名、収集元のディレクトリ名、コミットの SHA |

機密のファイルを検索の対象にするときは、各サービスがデータを利用する条件と保持する条件を確認してください。

## 開発時の確認

```bash
pnpm check
pnpm test
```

`pnpm check` は、TypeScript の型検査を実行します。
`pnpm test` は、`app/test/` にあるテストを実行します。
テストは、Cloudflare、Jev、Anthropic の API への通信を、決まった応答を返す関数に置き換えて実行します。
そのため、アカウントや API キーが無くても実行できます。
