# 全体構成とデータ登録

このリポジトリは、設定ファイルに書いたディレクトリにあるファイルの内容をもとに、質問に回答する HTTP API の実装である。
この文書は、実装の全体の構成と、ファイルの内容を検索できる形で保存する処理の実装を説明する。
質問に回答する処理の実装は [Hono RAG API の処理とテスト例](./rag-api.md) が、セットアップの手順は [README](../README.md) が説明する。

TypeScript、Node.js、HTTP、JSON、Git、シェルを使ったことがある読者に向けて書いている。
それ以外の用語は、初めて使う箇所で説明する。

[SPEC.md](../SPEC.md) は、この実装のもとになった設計書である。
文中の「SPEC §10」のような表記は、SPEC.md の節の番号を指す。
この文書は、SPEC.md を読んでいない読者も読めるように書いている。

## この実装が行う 2 つの処理

大量のデータから学習した結果を使って、入力から出力を計算するプログラムを、**AI モデル**と呼ぶ。
AI モデルのうち、文章を入力すると文章を出力するものを **LLM**（大規模言語モデル）と呼ぶ。
この実装は、検索と、回答の文の生成に、AI モデルを使う。

この実装は、質問を受け取ると、質問と意味が近い文章をファイルの中から検索する。
続いて、質問と、見つかった文章を LLM に入力し、LLM が出力した文章を回答の文にする。
検索した文章を LLM に入力して回答の文を出力させるこの方式を、**RAG**（Retrieval-Augmented Generation）と呼ぶ。

この実装が行う処理は、2 つに分かれる。
ファイルの内容を検索できる形で保存する処理を、**登録**と呼ぶ。
質問を受け取って回答の文を返す処理を、**回答の処理**と呼ぶ。

登録は、手元のマシンでコマンドを実行して行う。
コマンドを実行する人を、以降**管理者**と呼ぶ。
登録のコマンドが実行する TypeScript のファイルを、以降**登録のスクリプト**と呼ぶ。
登録のスクリプトは、次の 1 から 4 を順に行う。

1. 設定ファイル `rag.config.ts` に書いたディレクトリから、同じ設定ファイルに書いたパターンに一致するファイルを集める。
   このディレクトリを**収集元のディレクトリ**と呼ぶ。
2. 各ファイルの内容を、1800 文字以内の文章に分割する。
   分割した 1 つの文章を**チャンク**と呼ぶ。
3. 各チャンクを、AI モデルで、文章の意味を表す数値の配列に変換する。
   この配列を**ベクトル**と呼ぶ。
   2 つのベクトルの近さは計算で求められ、意味が近い文章のベクトルどうしは近くなる。
   文章をベクトルに変換する処理を **Embedding** と呼ぶ。
4. チャンクの本文とベクトルの組を、データベースに保存する。
   このデータベースは、ベクトルを保存し、指定したベクトルに近いベクトルを取り出せるもので、**ベクトルデータベース**と呼ぶ。
   保存先は、ファイルの種類ごとに分かれている。
   種類の一覧は、設定ファイルに書く。
   たとえば、文書、ソースコード、テストコードの 3 種類に分ける。
   保存先の 1 つ 1 つを **Index** と呼ぶ。

回答の処理は、Cloudflare（クラウドサービスを提供する事業者）のサーバーに配置して動かすプログラムが行う。
このプログラムは、動作を確かめるために、手元のマシンで動かすこともできる。
このプログラムに HTTP リクエストを送るプログラムを、以降**クライアント**と呼ぶ。
このプログラムは、質問が入った HTTP リクエストをクライアントから受け取るたびに、次の 1 から 7 を順に行う。

1. 質問を判定用の AI モデルに渡し、Index ごとに、その Index を検索する必要がある確率を答えさせる。
   確率が 0.40 以上の Index を、すべて選ぶ。
   0.40 以上の Index が 1 つも無いときと、判定用の AI モデルの呼び出しが失敗したときは、すべての Index を選ぶ。
2. 質問を、登録のときと同じ AI モデルでベクトルに変換する。
3. 選んだ Index のそれぞれから、質問のベクトルに近いベクトルを持つチャンクを、近い順に 8 件まで取り出す。
4. 取り出したチャンクを、並べ替え用の AI モデルを使って、質問との関連が強い順に並べ替え、上位 6 件を残す。
   この並べ替えを **Rerank** と呼ぶ。
5. 質問と、残したチャンクを判定用の AI モデルに渡し、2 つのことを答えさせる。
   1 つは、残したチャンクだけで質問に答えられる確率である。
   もう 1 つは、回答に必要な推論の難易度で、低い、中程度、高いの 3 つから選ばせる。
   確率が 0.70 以上のとき「答えられる」と判定し、0.70 未満のとき「答えられない」と判定する。
6. 5 の判定が「答えられない」で、1 で選ばなかった Index があるときは、選ばなかった Index からも、3 と同じ方法でチャンクを取り出す。
   3 で取り出したチャンクと、ここで取り出したチャンクを合わせて 4 をやり直し、残したチャンクで 5 をやり直す。
   6 を行うのは 1 回だけである。
7. 残したチャンクが 1 件以上あり、最後に行った 5 の判定が「答えられる」のときは、質問と、残したチャンクを LLM に入力し、回答の文を出力させる。
   LLM は 2 つあり、どちらを使うかは、設定ファイルに書いた選び方と、5 で答えさせた難易度から決まる。
   残したチャンクが 0 件のときと、最後に行った 5 の判定が「答えられない」のときは、LLM を使わず、`回答に必要な資料が不足しています。` という文を回答の文にする。

最後に、回答の文と、残したチャンクのもとになったファイルのパスを含む JSON を、クライアントに返す。
クライアントがリクエストで指定したときは、7 で LLM が出力している途中の文を、出力された順に、複数回に分けてクライアントに送る。

この文書が以降で説明するのは、設定ファイル、セットアップ、登録の実装である。

## 使うサービスとツール

このリポジトリには、内容を書き込んだ状態の `rag.config.ts` が入っている。
以降、その内容を**同梱の設定**と呼ぶ。

| 名前 | 説明 | この実装での用途 |
| --- | --- | --- |
| Cloudflare Workers | プログラムを Cloudflare のサーバーで実行するサービス。このサービスで動くプログラムを **Worker** と呼ぶ | 回答の処理を Worker として実行する |
| Vectorize | Cloudflare のベクトルデータベース | Index を作る場所。ベクトルを保存し、質問のベクトルに近いベクトルを検索する |
| Workers AI | Cloudflare が提供する、AI モデルを実行するサービス | Embedding、Rerank、回答の文の生成 |
| Wrangler | Cloudflare のコマンドラインツール | Index の作成、ベクトルの保存、手元のマシンでの Worker の起動、Worker の**デプロイ**（Worker を Cloudflare のサーバーに配置して、リクエストを受け取れる状態にすること） |
| Jev | 事業者の TypeSafe AI が提供する、判定用の AI モデル。問いと、判断の材料になるデータを渡すと、問いに対する確率か選択肢を返す。文章は生成しない | 回答の処理の 1 の判定と、5 の判定 |
| Vercel AI Gateway | 事業者の Vercel が提供するサービス。複数の事業者の AI モデルを、1 つの API から呼び出せる | Jev の呼び出し |
| Claude | 事業者の Anthropic が提供する LLM | 回答の文の生成。同梱の設定では、難易度が高いと判定した質問に使い、それ以外の質問には Workers AI の LLM を使う |
| Hono | Web フレームワーク（HTTP リクエストを処理するプログラムを書くためのライブラリ） | Worker での HTTP リクエストの処理 |
| pnpm | Node.js のパッケージマネージャー | 依存パッケージのインストールと、`package.json` に定義したコマンドの実行 |

Hono という名前は、この文書に 2 つの役割で現れる。
1 つは、上の表にある、Worker が使う Web フレームワークである。
もう 1 つは、収集元のディレクトリに置くファイルの例である。
SPEC が Hono のリポジトリを例に使っているので、同梱の設定も、Hono のリポジトリを収集元のディレクトリにしている。
2 つの役割のあいだに依存関係は無く、収集元のディレクトリを別のディレクトリに変えても、Worker は Web フレームワークの Hono を使い続ける。

## 実行場所とデータの流れ

次の図は、処理が動く場所と、呼び出しの向きを示す。
矢印は、矢印の元にあるものが、矢印の先にあるものを呼び出すか、読み取ることを表す。
矢印に付けた文字は、その呼び出しか読み取りの用途である。

```mermaid
flowchart TD
    subgraph Local["手元のマシン"]
        Scripts["登録のスクリプト"]
        Files["収集元のディレクトリのファイル"]
        Scripts -->|"ファイルの読み取り"| Files
    end
    subgraph CF["Cloudflare"]
        AI["Workers AI"]
        DB["Vectorize の Index"]
        W["Worker"]
    end
    Scripts -->|"チャンクの Embedding"| AI
    Scripts -->|"チャンクの本文とベクトルの保存"| DB
    Client["クライアント"] -->|"質問の送信"| W
    W -->|"質問の Embedding、Rerank、回答の文の生成"| AI
    W -->|"検索"| DB
    W -->|"回答の処理の 1 の判定と 5 の判定"| Jev["Jev（Vercel AI Gateway 経由）"]
    W -->|"回答の文の生成"| Claude["Claude（Anthropic の API）"]
```

図は、Worker を Cloudflare にデプロイした構成を示している。
この構成では、手元のマシンで動くのは、登録のスクリプトだけである。
Worker は、チャンクの本文を Vectorize から読み、手元のマシンにあるファイルを読まない。
このため、登録が終わったあとは、手元のマシンを停止していても、Worker は回答の文を返す。

## ファイルの配置

登録のスクリプトは `app/scripts/` に、Worker のコードは `app/src/` にある。
どちらも TypeScript で書いてある。
管理者が、TypeScript を JavaScript に変換するコマンドを実行する必要は無い。
`app/scripts/` のファイルは、Node.js が直接実行する。
Node.js は 22.18 以降、`.ts` ファイルから型の記述を取り除いて実行する機能を、標準で有効にしている。
`app/src/` のファイルは、Wrangler が、Worker を起動するときとデプロイするときに、1 つの JavaScript ファイルに変換する。

| ファイル | 役割 | SPEC |
| --- | --- | --- |
| `rag.config.ts` | 収集元のディレクトリごとに変える値を書く、設定ファイル | |
| `setup.sh` | セットアップの全体。依存パッケージのインストール、Wrangler のログイン、`setup.ts` の実行、秘密の値（他人に知らせてはならない値）を書くファイルの作成 | §10 |
| `app/scripts/setup.ts` | Wrangler の設定ファイルの生成と、Index の作成 | §10 |
| `app/scripts/config.ts` | 設定の型、設定の読み込み、設定から名前を決める処理、Wrangler の設定ファイルの内容 | §10、§33 |
| `app/scripts/classify.ts` | ファイルのパスから保存先の Index を決める、同梱の設定の規則 | §11 |
| `app/scripts/split-code.ts` | JavaScript と TypeScript のファイルを、ほかの文やブロックの中に入っていない文ごとに区切る処理 | §12 |
| `app/scripts/split-docs.ts` | Markdown（`#` で見出しを書く、文書の記法）のファイルを、見出しごとに区切る処理 | §13 |
| `app/scripts/split.ts` | ファイルを集め、チャンクにする処理 | §14 |
| `app/scripts/cloudflare.ts` | Workers AI の Embedding の呼び出しと、Wrangler の実行 | §15 |
| `app/scripts/index.ts` | チャンクを Embedding し、結果をファイルに書き出す処理 | §16 |
| `app/scripts/upload.ts` | 書き出したファイルの内容を Vectorize に保存する処理 | §17 |
| `app/src/config.ts` | AI モデルの名前、検索の件数、判定の境目にする数値、データの型 | §18 |
| `app/src/worker.ts` | HTTP リクエストの受け付け | §27 |
| `app/src/auth.ts` | API の実行を許可するかどうかの判定 | §27 |
| `app/src/rag.ts` | 回答の処理の全体 | §24、§26 |
| `app/src/router.ts` | 回答の処理の 1（検索する Index の選択） | §20 |
| `app/src/jev.ts` | Jev の呼び出し | §19 |
| `app/src/search.ts` | 回答の処理の 2 と 3（質問の Embedding と、Vectorize の検索） | §21 |
| `app/src/rerank.ts` | 回答の処理の 4（Rerank） | §22 |
| `app/src/assess.ts` | 回答の処理の 5（答えられるかの判定と、難易度の判定） | §23 |
| `app/src/llm.ts` | 回答の処理の 7（LLM の呼び出し） | §25 |
| `app/test/` | 登録のスクリプトのテストと、Worker のテスト | |
| `package.json` | 依存パッケージの一覧と、`pnpm run` で実行するコマンドの定義 | |
| `tsconfig.json` | TypeScript の型検査の設定 | |

## 設定ファイル rag.config.ts の項目

収集元のディレクトリごとに変える値は、リポジトリの直下にある `rag.config.ts` に書く。
`setup.sh` と登録のスクリプトは、実行のたびにこのファイルを読む。
同梱の設定は、`repositories/hono` に置いた Hono のリポジトリを収集元のディレクトリにする。
コメントを除いた内容は、次のとおりである。

```ts
import { classify } from './app/scripts/classify.ts'
import { defineConfig } from './app/scripts/config.ts'

export default defineConfig({
  name: 'oss',
  root: 'repositories/hono',
  include: ['**/*.{md,mdx,ts,tsx,js,jsx,mts,cts,mjs,cjs}'],
  exclude: ['**/{node_modules,dist,build,vendor}/**', '**/*.min.js'],
  indexes: {
    docs: '公開API、導入、設定、利用方法、文書化された仕様を確認する必要があるか？',
    source: '内部実装、依存関係、処理順序、データ構造、エラー原因を確認する必要があるか？',
    tests: '実際の挙動、境界条件、例外、回帰テスト、期待結果を確認する必要があるか？',
  },
  classify,
  llm: { mode: 'auto', cloudflare: '@cf/openai/gpt-oss-20b', claude: 'claude-sonnet-4-6' },
})
```

記号を使ってファイルのパスの集合を表す書き方を、**glob** と呼ぶ。
glob では、`*` は `/` を含まない任意の文字列に、`**` は 0 個以上のディレクトリに、`{a,b}` は `a` か `b` に一致する。
収集するファイルを表す `include` と、収集しないファイルを表す `exclude` は、glob で書く。
上の `include` は、任意の深さのディレクトリにある、拡張子が `md`、`mdx`、`ts`、`tsx`、`js`、`jsx`、`mts`、`cts`、`mjs`、`cjs` のいずれかのファイルを表す。

| 項目 | 内容 |
| --- | --- |
| `name` | プロジェクト名。Worker の名前と、Vectorize に作る Index の名前の一部になる |
| `root` | 収集元のディレクトリ。絶対パスか、`rag.config.ts` があるディレクトリからの相対パスで書く |
| `include` | 収集するファイルを表す glob の配列。`root` からの相対パスと照合する |
| `exclude` | 収集しないファイルを表す glob の配列。`include` に一致したファイルも、`exclude` に一致すれば収集しない |
| `indexes` | Index の一覧。キーが Index の名前である。値は、その Index を検索する必要があるかを Jev に判定させる問いの文である |
| `classify` | ファイルの `root` からの相対パスを受け取り、そのファイルのチャンクを保存する Index の名前を返す関数。`undefined` を返したファイルは登録しない |
| `llm.mode` | 回答の文を生成する LLM の選び方。`auto` は、難易度が高いと Jev が判定した質問に Claude を使い、それ以外の質問に Workers AI の LLM を使う。`cloudflare` は常に Workers AI の LLM を、`claude` は常に Claude を使う |
| `llm.cloudflare` | Workers AI で回答の文を生成するときの、LLM のモデル名 |
| `llm.claude` | Claude で回答の文を生成するときのモデル名 |

`defineConfig` は、受け取った設定を、変更せずに返す関数である。
設定をこの関数に渡して書くと、TypeScript の型検査が、項目の名前の誤りと、値の型の誤りを報告する。
型検査は、`pnpm check` というコマンドで実行する。
`setup.sh` と登録のスクリプトは、型検査を行わずに `rag.config.ts` を読む。

`defineConfig` と設定の型は、`app/scripts/config.ts` にある。
次のコードは、その型から `indexes` と `classify` 以外の項目とコメントを省いたものである。

```ts
export type RagConfig<K extends string = string> = {
  indexes: Record<K, string>
  classify: (path: string) => K | undefined
}

export const defineConfig = <K extends string>(config: RagConfig<K>) => config
```

型引数 `K` は、Index の名前の集合を表す。
`indexes` のキーの型と、`classify` の戻り値の型に、同じ `K` を使っている。
`classify` の戻り値の型が、`'docs' | 'tests' | 'source'` のような文字列リテラル型のユニオンのとき、TypeScript は、`K` をそのユニオンと推論する。
このとき、型検査は、`indexes` のキーの集合が `K` と一致しない設定を、エラーとして報告する。
`classify` が返す名前が `indexes` のキーに無い設定も、`indexes` のキーにある名前を `classify` が返さない設定も、エラーになる。
同梱の設定の `classify` の戻り値の型は `'docs' | 'tests' | 'source'` なので、同梱の設定の `indexes` から `tests` を消すと、型検査は `tests` が無いことを報告する。

`classify` の戻り値の型が `string` のときは、`K` が `string` になり、型検査は 2 つの集合を比べない。
その場合に `classify` が `indexes` に無い名前を返すと、登録のスクリプトが、エラーを表示して終了する。

### 設定から決まる名前

以降、`indexes` のキー（同梱の設定では `docs`、`source`、`tests`）を **Index 名**と呼ぶ。
Vectorize に作る Index には、Index 名の前にプロジェクト名を付けた名前を使う。
こちらの名前を **Vectorize Index 名**と呼ぶ。

Worker のコードは、Vectorize と Workers AI を、**バインディング**と呼ぶオブジェクトを通して呼び出す。
Cloudflare Workers は、Worker に HTTP リクエストを渡すたびに、`env` というオブジェクトも渡す。
バインディングは、`env` のプロパティとして Worker に渡る。
このプロパティの名前を**バインディング名**と呼ぶ。

`app/scripts/config.ts` の `resolveConfig` 関数は、設定の `name` と Index 名から、次の名前を決める。

| 決まるもの | 規則 | 同梱の設定の `docs` の場合 |
| --- | --- | --- |
| Worker の名前 | `<name>-rag` | `oss-rag` |
| Vectorize Index 名 | `<name>-<Index 名>` | `oss-docs` |
| Index のバインディング名 | Index 名を大文字にし、`-` を `_` に置き換える | `DOCS` |
| Embedding の結果を書き出すファイル | `data/<Index 名>.ndjson` | `data/docs.ndjson` |

`resolveConfig` は、`root` も絶対パスに変換する。
`root` が相対パスのときは、`rag.config.ts` があるディレクトリを基準にする。

### Wrangler の設定ファイル wrangler.jsonc

Wrangler は、Worker の名前と、Worker に渡すバインディングを、設定ファイル `wrangler.jsonc` から読む。
この実装では、管理者は `wrangler.jsonc` を書かない。
`setup.sh` が、`rag.config.ts` から `wrangler.jsonc` を生成する。
生成する内容は、`app/scripts/config.ts` の `wranglerConfig` 関数が決める。
同梱の設定から生成される `wrangler.jsonc` は次のとおりである。

```jsonc
{
  "name": "oss-rag",
  "main": "app/src/worker.ts",
  "compatibility_date": "2026-12-06",
  "compatibility_flags": [
    "nodejs_compat"
  ],
  "ai": {
    "binding": "AI",
    "remote": true
  },
  "vectorize": [
    {
      "binding": "DOCS",
      "index_name": "oss-docs",
      "remote": true
    },
    {
      "binding": "SOURCE",
      "index_name": "oss-source",
      "remote": true
    },
    {
      "binding": "TESTS",
      "index_name": "oss-tests",
      "remote": true
    }
  ],
  "vars": {
    "CF_LLM_MODEL": "@cf/openai/gpt-oss-20b",
    "CLAUDE_MODEL": "claude-sonnet-4-6",
    "LLM_MODE": "auto",
    "RAG_INDEXES": [
      {
        "name": "docs",
        "binding": "DOCS",
        "instructions": "公開API、導入、設定、利用方法、文書化された仕様を確認する必要があるか？"
      },
      {
        "name": "source",
        "binding": "SOURCE",
        "instructions": "内部実装、依存関係、処理順序、データ構造、エラー原因を確認する必要があるか？"
      },
      {
        "name": "tests",
        "binding": "TESTS",
        "instructions": "実際の挙動、境界条件、例外、回帰テスト、期待結果を確認する必要があるか？"
      }
    ]
  }
}
```

| キー | 内容 |
| --- | --- |
| `name` | Worker の名前 |
| `main` | Worker として最初に実行するファイル。Wrangler は、このファイルと、このファイルが import するファイルを、1 つの JavaScript ファイルに変換する |
| `compatibility_date` | Cloudflare Workers の実行環境の動作を、この日付の時点のものに固定する指定。SPEC §10 と同じ日付にしている |
| `compatibility_flags` | `nodejs_compat` は、Worker の中で Node.js と互換の API を使えるようにする指定。SPEC §10 と同じ指定にしている |
| `ai` | Workers AI のバインディング。バインディング名は `AI` で、Worker は `env.AI` として受け取る |
| `vectorize` | Index ごとのバインディング。Worker は、`oss-docs` を呼び出すバインディングを `env.DOCS` として受け取る |
| `vars` | Worker に渡す、秘密ではない値。Worker は `env.LLM_MODE` のように、`env` のプロパティとして受け取る |

`ai` と `vectorize` にある `remote: true` は、Worker を手元のマシンで起動したときの、バインディングの呼び出し先を決める。
Worker を手元のマシンで起動するコマンドは、`wrangler dev` である。
`remote: true` を指定したバインディングは、`wrangler dev` で起動した Worker からの呼び出しも、Cloudflare 上の Workers AI と Vectorize に送る。

`vars` の 4 つの値は、設定の次の項目から作る。

| `vars` の名前 | もとになる設定 | 内容 |
| --- | --- | --- |
| `CF_LLM_MODEL` | `llm.cloudflare` | Workers AI で回答の文を生成するときの、LLM のモデル名 |
| `CLAUDE_MODEL` | `llm.claude` | Claude で回答の文を生成するときのモデル名 |
| `LLM_MODE` | `llm.mode` | 回答の文を生成する LLM の選び方 |
| `RAG_INDEXES` | `indexes` | Index ごとの、Index 名（`name`）、バインディング名（`binding`）、Jev に判定させる問いの文（`instructions`） |

Worker のコードには、Index 名も、Index のバインディング名も書いていない。
Worker は、リクエストを処理するたびに `env.RAG_INDEXES` を読み、そこにある Index 名、バインディング名、問いの文を使う。
このため、Index を追加するとき、削除するとき、Index 名を変えるときに書き換えるファイルは `rag.config.ts` だけで、`app/src/` のコードは書き換えない。

`rag.config.ts` を書き換えたあとに `setup.sh` を実行すると、次のようになる。

- `wrangler.jsonc` が、新しい `rag.config.ts` の内容で生成される。
- 追加した Index と、Index 名を変えたあとの Index が、Vectorize に空の状態で作成される。
  その Index にチャンクを保存するには、登録をやり直す。
- 設定から消した Index と、Index 名を変える前の Index は、Vectorize に残る。
  `setup.sh` は Index を削除しないからである。
- デプロイ済みの Worker は、デプロイした時点の `wrangler.jsonc` の内容で動き続ける。
  新しい内容で動かすには、`wrangler deploy` コマンドでデプロイし直す。

`wrangler.jsonc` は `rag.config.ts` から作り直せるので、Git では管理しない（`.gitignore` に書いてある）。
`wrangler.jsonc` を直接書き換えても、次に `setup.sh` を実行したときに上書きされる。

## セットアップの処理

`setup.sh` は Bash のスクリプトで、次の 1 から 6 を上から順に実行する。
先頭で `set -euo pipefail` を指定している。
この指定があると、Bash は、コマンドが 0 以外の終了コードで終了した時点で、後続の処理を実行せずにスクリプトを終了する。
ただし、`A || B` という形の行の `A` は、この規則の対象にならない。
`A || B` は、`A` が 0 以外の終了コードで終了したときだけ `B` を実行する書き方で、3、5、6 がこの形を使っている。

1. `setup.sh` があるディレクトリに移動する。
   このため、どのディレクトリから `setup.sh` を起動しても、処理の内容は変わらない。
2. `pnpm install --frozen-lockfile` を実行し、依存パッケージをインストールする。
   `--frozen-lockfile` は、`pnpm-lock.yaml` に記録されたバージョンをインストールし、`pnpm-lock.yaml` を書き換えない指定である。
3. `pnpm exec wrangler whoami --json` を実行し、Wrangler が Cloudflare にログインしているかを調べる。
   `--json` を付けたこのコマンドは、ログインしていないときに、0 以外の終了コードで終了する。
   そのときだけ、`pnpm exec wrangler login` を実行する。
   `wrangler login` はブラウザーを開き、Cloudflare のアカウントの操作を Wrangler に許可するかを尋ねる。
4. `node app/scripts/setup.ts` を実行する。
   `setup.ts` は、`wrangler.jsonc` の生成と、Index の作成を行う。
   処理の詳細は、この一覧のあとに書く。
5. `.env` というファイルが無ければ、作成する。
   内容は `WORKERS_AI_ACCOUNT_ID=` と `WORKERS_AI_API_TOKEN=` の 2 行で、値は空である。
6. `.dev.vars` というファイルが無ければ、作成する。
   内容は `AI_GATEWAY_API_KEY=`、`ANTHROPIC_API_KEY=`、`RAG_API_KEY=<ランダムな文字列>` の 3 行である。
   base64url は、バイト列を、英字、数字、`-`、`_` の 64 種類の文字で表す方式である。
   ランダムな文字列は、32 バイトの乱数を base64url で表した 43 文字である。

5 と 6 の前に `umask 077` を実行しているので、作成したファイルを読み書きできるのは、ファイルの所有者だけになる。

`.env` は、登録のスクリプトが読むファイルである。
管理者は、次の 2 つの値を書き込む。

| 変数 | 内容 |
| --- | --- |
| `WORKERS_AI_ACCOUNT_ID` | Cloudflare のアカウント ID |
| `WORKERS_AI_API_TOKEN` | Cloudflare の API トークン。API トークンは、Cloudflare の API を呼び出すときに送る秘密の文字列で、実行できる操作がトークンごとに決まっている。Workers AI の AI モデルを実行できるトークンを書く |

`.dev.vars` は、`wrangler dev` が読むファイルである。
`wrangler dev` は、ここに書いた値を、起動した Worker に `env` のプロパティとして渡す。
サービスの API を呼び出すときに送る秘密の文字列を、**API キー**と呼ぶ。

| 変数 | 内容 |
| --- | --- |
| `AI_GATEWAY_API_KEY` | Vercel AI Gateway の API キー。Worker が Jev を呼び出すときに使う |
| `ANTHROPIC_API_KEY` | Anthropic の API キー。Worker が Claude を呼び出すときに使う |
| `RAG_API_KEY` | クライアントが、この実装の API を呼び出すときに送る API キー。Worker は、クライアントが送った値とこの値を比較する。`setup.sh` がランダムな文字列を書き込む |

4 で実行する `setup.ts` は、次の処理を行う。

1. `rag.config.ts` を読み、「Wrangler の設定ファイル wrangler.jsonc」の節に示した内容の `wrangler.jsonc` を、`rag.config.ts` と同じディレクトリに書き出す。
   すでに `wrangler.jsonc` があれば上書きする。
2. 設定の `indexes` に書いた順に、Index ごとに `wrangler vectorize get <Vectorize Index 名>` を実行する。
   `setup.ts` は、このコマンドが終了コード 0 で終了すれば、その名前の Index がすでにあると判断し、次の Index に進む。
   0 以外の終了コードで終了すれば、理由を区別せずに、Index が無いと判断する。
3. 無いと判断した Index について、`wrangler vectorize create <Vectorize Index 名> --dimensions=1024 --metric=cosine` を実行し、Index を作成する。
   このコマンドが 0 以外の終了コードで終了したときは、残りの Index を処理せずに、終了コード 1 で終了する。

`--dimensions=1024` は、Index に保存するベクトルが 1024 個の数値で構成されることを指定する。
Embedding に使う AI モデル `@cf/baai/bge-m3` が 1024 個の数値のベクトルを出力するので、それに合わせている。
`--metric=cosine` は、2 つのベクトルの近さをコサイン類似度（2 つのベクトルがなす角の余弦）で測ることを指定する。

`setup.sh` は何度実行してもよい。
再実行したとき、`wrangler.jsonc` は現在の `rag.config.ts` の内容で上書きされる。
すでにある Index、`.env`、`.dev.vars` は変更されない。

## 登録の処理

登録は 2 つのコマンドで行う。
`pnpm run index` は、収集元のディレクトリのファイルからベクトルを作り、`data/` ディレクトリのファイルに書き出す。
`pnpm run upload` は、`data/` ディレクトリのファイルの内容を Vectorize に保存する。

`pnpm run index` は、`node --env-file-if-exists=.env app/scripts/index.ts` を実行する。
`--env-file-if-exists=.env` は、`.env` があれば、その内容を環境変数として読み込む指定である。
`index.ts` は `rag.config.ts` を読み、この節の 1 から 7 を実行する。
1 から 5 は `app/scripts/split.ts` の `splitFiles` 関数に、6 と 7 は `app/scripts/index.ts` の `buildIndexes` 関数にある。
`splitFiles` は、1 を 1 回行ったあと、2 から 5 をファイルごとに行う。
`buildIndexes` は、`splitFiles` がすべてのファイルを処理し終えたあとに、6 と 7 を Index ごとに行う。
8 は、`pnpm run upload` が実行する。

### 1. ファイルを集める

`splitFiles` は、Node.js の `fs.globSync` 関数に `include` と `exclude` を渡し、`root` の配下で一致するパスの一覧を得る。
`root` 自体がシンボリックリンクのときは、リンクの先のディレクトリの配下を調べる。
この一覧から、次の 2 つの条件を両方満たすものだけを残す。

- ディレクトリ、シンボリックリンク、デバイスファイルのような特殊なファイルのどれでもない。
- `root` からそのファイルまでの途中にあるディレクトリが、どれもシンボリックリンクではない。

2 つ目の条件は、Node.js の `fs.realpathSync` 関数で判定している。
この関数は、パスに含まれるシンボリックリンクを、すべてリンクの先に置き換えたパスを返す。
`splitFiles` は、ファイルのパスをこの関数に渡し、戻り値がもとのパスと同じであるファイルだけを残す。
シンボリックリンクを除くのは、リンクの先が `root` の外にあるファイルを登録しないためである。
リンクの先が `root` の中にあるシンボリックリンクも、区別せずに除く。

残ったファイルを、相対パスの文字列の昇順に並べる。
1 件も残らなかったときは、`No files match include in <root のパス>` というエラーを表示して終了する。
`root` のディレクトリが存在しないときは、`ENOENT` を含むエラーを表示して終了する。

`fs.globSync` の照合には、次の性質がある。

- `.gitignore` を参照しない。
  Git が無視しているファイルも、`include` に一致して `exclude` に一致しなければ集める。
- 名前がドットで始まるファイルとディレクトリは、`*` と `**` に一致しない。
  `.github/**/*.md` のように、ドットで始まる名前をパターンに書くと、一致する。
- 大文字と小文字を、Linux では区別し、macOS と Windows では区別しない。
  Linux では、`README.MD` は `**/*.md` に一致しない。

### 2. 保存先の Index を決める

`splitFiles` は、ファイルごとに、相対パスを `classify` に渡す。
パスの区切りは、Windows でも `/` に変換してから渡す。
`classify` の戻り値によって、次のように処理が分かれる。

| `classify` の戻り値 | 処理 |
| --- | --- |
| `indexes` にある Index 名 | そのファイルのチャンクを、その Index に保存する |
| `undefined` か空文字列 | そのファイルを登録しない |
| `indexes` に無い、空でない文字列 | `classify returned unknown index "<戻り値>": <パス>` というエラーを表示して終了する |

同梱の設定の `classify`（`app/scripts/classify.ts`）は、次の規則を上から順に調べ、最初に当てはまった Index 名を返す。
大文字と小文字は区別しない。

| 順 | 条件 | 返す Index 名 |
| --- | --- | --- |
| 1 | パスが `.md` か `.mdx` で終わる | `docs` |
| 2 | ファイルが、`__tests__`、`test`、`tests`、`spec`、`specs`、`__snapshots__` のいずれかの名前のディレクトリの配下にある。そのディレクトリの直下でなくてもよい | `tests` |
| 3 | ファイル名が `.test.<拡張子>` か `.spec.<拡張子>` で終わる | `tests` |
| 4 | 1 から 3 のどれにも当てはまらない | `source` |

規則 1 を最初に調べるので、`tests/README.md` は `docs` になる。

### 3. 文書とコードの構造で区切る

`splitFiles` は、ファイルを UTF-8 のテキストとして読み、拡張子に応じた方法で、テキストを複数の文字列に区切る。
区切ってできた文字列の 1 つ 1 つを、**区間**と呼ぶ。
Markdown のファイルでは、1 つの見出しとその下の文章が、1 つの区間になる。
JavaScript と TypeScript のファイルでは、たとえば、1 つの関数宣言が 1 つの区間になる。
先に区間に区切るのは、チャンクの境界を、見出しの境界と宣言の境界に合わせるためである。

テキストを文法に従って解析し、見出しや関数宣言のような要素を木の形で表したデータを、**AST**（抽象構文木）と呼ぶ。
AST の各要素は、テキストの何文字目から何文字目までに当たるかの情報を持つ。
区切る位置は、AST から求める。

ほかの文やブロックの中に入っていない文を、**最上位の文**と呼ぶ。
import 文、関数宣言、クラス宣言、変数宣言は、ほかの文やブロックの中に書かれていなければ、最上位の文である。
JavaScript と TypeScript のファイルは、最上位の文ごとに区切る。

| 拡張子 | 区切り方 | 関数 |
| --- | --- | --- |
| `.md`、`.mdx` | 見出しごと | `app/scripts/split-docs.ts` の `splitDocs` |
| `.js`、`.ts`、`.cjs`、`.mjs`、`.cts`、`.mts`、`.jsx`、`.tsx` | 最上位の文ごと | `app/scripts/split-code.ts` の `splitCode` |
| 上記以外 | 区切らない。ファイルの全体が 1 つの区間になる | |

拡張子の大文字と小文字は区別しない。
区切り方は、保存先の Index ではなく拡張子で決まる。
このため、`classify` を別の関数に変えても、区切り方は変わらない。

`splitDocs` は、remark というライブラリで、Markdown のテキストから AST を作る。
GFM（GitHub Flavored Markdown）は、表と打ち消し線を含むいくつかの構文を、Markdown に加えた仕様である。
`splitDocs` は、GFM の構文も解析する。
MDX は、Markdown の中に、JSX（HTML に似たタグを JavaScript の中に書く構文）と JavaScript の式を書ける形式である。
`splitDocs` は、パスが小文字の `.mdx` で終わるファイルを、MDX として解析する。
MDX としての解析が失敗したファイルと、拡張子が `.MDX` のように大文字を含むファイルは、Markdown として解析する。

`splitDocs` は、ほかの要素の中に入っていない見出しの開始位置で、テキストを区切る。

- 1 つの区間は、見出しの行から、次の見出しの直前までである。
- 最初の見出しより前にテキストがあれば、そのテキストも 1 つの区間になる。
- 見出しのレベル（`#` の個数）は区別しない。
  `#` の見出しでも `###` の見出しでも区切る。
  見出しの文字列の次の行に `===` か `---` を書く形式の見出しでも区切る。
- 引用の中にある見出しと、リストの項目の中にある見出しでは、区切らない。
- コードブロックの中にある `#` で始まる行は、AST では見出しではないので、そこでは区切らない。
- 区切る位置になる見出しが 1 つも無いファイルは、全体が 1 つの区間になる。
  空のファイルからは、区間ができない。

`splitCode` は、TypeScript のコンパイラーが提供する `ts.createSourceFile` 関数で AST を作る。
この関数は構文の解析だけを行い、型の検査は行わない。

`splitCode` は、最上位の文の 1 つ 1 つを区間にする。
各区間は、その文の直前にあるコメントと空行を含む。

クラスの `{` と `}` のあいだに書く要素を、クラスのメンバーと呼ぶ。
コンストラクター、メソッド、プロパティは、メンバーである。
`class A { }` という形のクラス宣言だけは、次の 2 つの条件を両方満たすときに、メンバーの 1 つ 1 つを区間にする。

- クラス宣言の文字数が 1800 を超える。
  この文字数には、クラス宣言の直前にあるコメントと空行を含めない。
- クラスにメンバーが 1 つ以上ある。

このとき、`splitCode` は、各区間の先頭に `// Class: <クラス名>` という行を足す。
この行はもとのファイルには無く、メンバーが属するクラスの名前をチャンクの本文に残すために足している。
名前の無いクラスでは、クラス名の位置に `anonymous` と書く。
`const A = class { }` のように、式として書いたクラスは、メンバーごとには区切らない。

`splitCode` の区切り方では、次のテキストがどの区間にも入らない。

- メンバーごとに区切ったクラスの、クラス宣言の行（`class A extends B {`）、クラスに付けたデコレーター（`@name` の形で宣言の前に書く注釈）、クラスの直前のコメント、最後のメンバーより後ろにあるコメント、クラスを閉じる `}`。
- ファイルの最後の文より後ろにあるコメント。

文が 1 つも無いファイル（たとえば、コメントだけのファイル）からは、区間ができない。

### 4. 文字数で分割する

`splitFiles` は、区間の 1 つ 1 つを、`RecursiveCharacterTextSplitter` というクラスで分割する。
このクラスは、LangChain（LLM を使うアプリケーションを作るためのライブラリ）が提供している。
以降、`RecursiveCharacterTextSplitter` を**分割器**と呼ぶ。
分割器には、1 つのチャンクの文字数の上限を 1800 に、隣り合う 2 つのチャンクに重複して入れる文字数の上限を 200 に設定している（SPEC §8）。
分割器が返す文字列の 1 つ 1 つが、チャンクの本文になる。

- 1800 文字以内の区間は、前後の空白を取り除いたものが、1 つのチャンクの本文になる。
- 1800 文字を超える区間は、複数のチャンクに分かれる。
  分割器は、区間を空行で断片に区切る。
  1800 文字を超える断片は改行で区切り、それでも超える断片は空白で区切り、それでも超える断片は 1 文字ずつに区切る。
  続いて、断片を前から順に、1800 文字を超えない範囲でつなぎ、1 つのチャンクにする。
- 分かれたチャンクのうち隣り合う 2 つは、最大 200 文字の同じテキストを含む。
  分割器が、前のチャンクの末尾にある断片を、次のチャンクの先頭にも入れるからである。
  入れる断片は、末尾から順に取り、合計が 200 文字以内に収まる範囲である。
  末尾の 1 つの断片が 200 文字より長いときは、何も入れない。
- 空白だけの区間からは、チャンクができない。

文字数は、JavaScript の文字列の `length` で数える。
Embedding の AI モデルが入力を数える単位（トークン）の数ではない。

### 5. チャンクに ID と、もとのファイルを示す情報を付ける

Vectorize は、1 つのベクトルに、ID と、**metadata** と呼ぶ JSON オブジェクトを付けて保存する。
`splitFiles` は、チャンクごとに、次の metadata と ID を作る。
metadata には、チャンクの本文と、チャンクのもとになったファイルを示す情報を入れる。

ID は、ハッシュ値から作る。
ハッシュ値は、任意の長さのデータから決まった長さの値を計算する関数が返す値で、同じデータからは、常に同じハッシュ値ができる。
この実装は、256 ビットのハッシュ値を返す SHA-256 という関数を使う。

| フィールド | 内容 |
| --- | --- |
| `metadata.repository` | `root` のディレクトリ名。同梱の設定では `hono` |
| `metadata.commit` | `root` が Git リポジトリのとき、`HEAD` が指すコミットの SHA。それ以外のときは、このフィールドは無い |
| `metadata.kind` | 保存先の Index 名 |
| `metadata.path` | ファイルの `root` からの相対パス。区切りは `/` |
| `metadata.text` | チャンクの本文 |
| `id` | `[repository, path, text]` という配列を JSON にした文字列の、SHA-256 のハッシュ値の 16 進表記（64 文字） |

`commit` を付けるかどうかは、`root` の直下に `.git` があるかで判定する。
`root` が、別の Git リポジトリの中にあるだけのディレクトリのときは、`commit` を付けない。
SHA は `git -C <root> rev-parse HEAD` で取得し、このコマンドが失敗したときも `commit` を付けない。

`commit` は、登録を実行した時点で `HEAD` が指していたコミットを記録するだけの値である。
チャンクの本文は、常にディレクトリにある現在のファイルから読む。
したがって、コミットしていない変更があるファイルでは、登録された本文と、そのコミットの内容は一致しない。

ID は、`root` のディレクトリ名、ファイルのパス、チャンクの本文の 3 つから計算する。
このため、同じファイルから同じ本文のチャンクが作られれば、何度登録しても同じ ID になる。
1 回の実行の中で同じ ID のチャンクが複数できたとき（同じファイルの中に同じ本文が 2 回現れたとき）は、1 件だけを残す。

Vectorize が保存できる metadata は、1 ベクトルあたり 10 KiB までである。
`splitFiles` は、metadata を JSON にした文字列が 10240 バイトを超えるチャンクを見つけると、`Metadata exceeds 10KiB: <パス>` というエラーを表示して終了する。
この検査は Embedding より前に行うので、検査で終了する実行は Workers AI を 1 回も呼び出さない。

### 6. Embedding する

`buildIndexes` は、Index ごとに、その Index に保存するチャンクを 16 件ずつに分け、16 件ごとに Workers AI を 1 回呼び出す。
Index を処理する順は、`rag.config.ts` の `indexes` に書いた順である。
呼び出しは `app/scripts/cloudflare.ts` の `embed` 関数が行い、次の HTTP リクエストを送る。

| 項目 | 値 |
| --- | --- |
| メソッドと URL | `POST https://api.cloudflare.com/client/v4/accounts/<WORKERS_AI_ACCOUNT_ID>/ai/run/@cf/baai/bge-m3` |
| `Authorization` ヘッダー | `Bearer <WORKERS_AI_API_TOKEN>` |
| `Content-Type` ヘッダー | `application/json` |
| 本文 | `{"text": [1 件目の文字列, 2 件目の文字列, ...]}` |

`WORKERS_AI_ACCOUNT_ID` と `WORKERS_AI_API_TOKEN` は、`.env` から読み込んだ環境変数である。
どちらかが空のとき、`embed` は `Set WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN in .env` というエラーを投げる。

本文の `text` に入れる文字列は、チャンクごとに、`metadata.path`、改行、`metadata.text` をこの順につないだものである。
AI モデルは、この文字列の全体からベクトルを計算する。
このため、チャンクの本文が同じでも、ファイルのパスが違えば、ベクトルは違う値になる。

Workers AI の応答の JSON は、`result.data` にベクトルの配列を持つ。
`buildIndexes` は、配列の i 番目のベクトルを、送った i 番目の文字列のベクトルとして使う。
応答の HTTP ステータスが 200 番台でないとき、または応答の JSON の `success` が `false` であるか無いとき、`embed` は応答の JSON をメッセージにしたエラーを投げる。
応答の本文が JSON として読めないときは、JSON の解析のエラーが投げられる。
エラーが投げられると、`pnpm run index` はそのエラーを表示して終了する。
失敗した呼び出しをやり直す処理は無い。

### 7. Index ごとのファイルに書き出す

1 行に 1 つの JSON を書くテキストの形式を、**NDJSON** と呼ぶ。
`buildIndexes` は、1 つの Index のチャンクをすべて Embedding し終えると、結果を NDJSON の形式で `data/<Index 名>.ndjson` に書き出す。
このファイルの 1 行は 1 つのベクトルを表し、次の形をしている。
次の例の値は説明のためのもので、`…` は省略を表す。

```json
{"id":"9f2c…","metadata":{"repository":"hono","commit":"717d…","kind":"docs","path":"README.md","text":"# Hono\n\n…"},"values":[0.0123,-0.0456,…]}
```

`values` は、Workers AI が返した 1024 個の数値である。

書き出しは、Index ごとに 1 回だけ行う。
`data/` ディレクトリが無ければ、書き出す前に作成する。
チャンクが 0 件の Index には、空のファイルを書き出す。
書き出したあと、`<Index 名>: <件数> chunks` という行を表示する。

Embedding の途中でエラーが起きたとき、処理中だった Index と、まだ処理していない Index のファイルには何も書き込まない。
それらのファイルが前回の実行で作られていれば、前回の内容のまま残る。
先に処理を終えた Index のファイルは、今回の内容になっている。

### 8. Vectorize に保存する

`pnpm run upload` は、`node app/scripts/upload.ts` を実行する。
同じ ID のベクトルが Index に無ければ追加し、あれば置き換える操作を、**upsert** と呼ぶ。
`upload.ts` は、Wrangler の `vectorize upsert` コマンドで、ベクトルを Vectorize に送る。
`upload.ts` は、設定の `indexes` に書いた順に、Index ごとに次の処理を行う。

1. `data/<Index 名>.ndjson` が無いか、空のファイルであれば、その Index には何もしない。
2. `wrangler vectorize upsert <Vectorize Index 名> --file=<data/<Index 名>.ndjson の絶対パス>` を実行する。
   Wrangler は、このファイルにある ID、metadata、ベクトルを Vectorize に送る。
3. 2 のコマンドが 0 以外の終了コードで終了したときは、残りの Index を処理せずに、終了コード 1 で終了する。

同じファイルの同じ本文から作ったチャンクは同じ ID になるので、登録を繰り返しても、同じチャンクが 1 つの Index に 2 件保存されることは無い。

`upload.ts` と `setup.ts` は、Wrangler を `node node_modules/wrangler/bin/wrangler.js <引数>` の形で起動する（`app/scripts/cloudflare.ts` の `wrangler` 関数）。
Wrangler は、`wrangler login` で Cloudflare から受け取った認証情報を使って、Cloudflare の API を呼び出す。
`.env` の `WORKERS_AI_API_TOKEN` を使うのは、Embedding の呼び出しだけである。

Vectorize は、`upsert` コマンドが終了した時点では、受け取ったベクトルの Index への書き込みを終えていないことがある。
このため、コマンドが終了した直後は、送ったチャンクがまだ検索の結果に現れないことがある。
`wrangler vectorize info <Vectorize Index 名>` は、Index に書き込み済みのベクトルの件数を `vectorCount` として表示する。

## 登録のテスト

`app/test/` には、3 つのテストファイルがある。
`split.test.ts` と `index.test.ts` は登録のスクリプトのテストで、`worker.test.ts` は Worker のテストである。
`worker.test.ts` は、[Hono RAG API の処理とテスト例](./rag-api.md) が説明する。

テストは `pnpm test` で実行する。
このコマンドは、Node.js に付属するテストランナーで、`app/test/` にある `*.test.ts` をすべて実行する。

登録のテストは、`repositories/hono` に Hono のリポジトリが無くても実行でき、Cloudflare にも接続しない。
理由は、それぞれ次のとおりである。

- 収集元のディレクトリを、テストごとに一時ディレクトリに作る。
  `app/test/project.ts` の `project` 関数が、テストから渡されたファイルを一時ディレクトリの `repo/` に書き出し、`root` を `repo` にした設定を返す。
  この設定の `include`、`exclude`、`classify`、`llm` と、3 つの Index 名は、同梱の設定と同じである。
  テストが終わると、一時ディレクトリを削除する。
- Workers AI に HTTP リクエストを送らない。
  テストは、HTTP リクエストを送るグローバルの `fetch` 関数を、決まったベクトルを返す関数に置き換える。

Wrangler を起動する `setup.ts` と `upload.ts` には、テストが無い。

`split.test.ts` には、次の 7 つのテストがある。
表の左の列は、テストファイルに書いてあるテストの名前である。

| テスト | 確かめること |
| --- | --- |
| `classify は SPEC §11 の分類例どおりに Index を決める` | 同梱の設定の `classify` が、7 つのパスに対して返す Index 名 |
| `splitDocs は Markdown AST の見出しで分割し、コードブロック内の # を見出しにしない` | 見出しごとに区切ること。コードブロックの中の `#` では区切らないこと。最初の見出しより前のテキストを 1 つの区間にすること。区間をつなぐと、もとのテキストに戻ること。MDX として解析できないファイルを、Markdown として区切ること |
| `splitCode はトップレベルの宣言で分割し、1800 文字を超えるクラスをメンバー単位にする` | 最上位の文ごとに区切ること。1800 文字を超えるクラスをメンバーごとに区切り、`// Class:` の行を足すこと |
| `splitFiles は指定ディレクトリ配下の対象ファイルを集め、種類ごとの Index に振り分ける` | `include` と `exclude` に従って集めること。ドットで始まるディレクトリとシンボリックリンクを集めないこと。保存先の Index、metadata、ID の値 |
| `splitFiles は Git の履歴ではなくディレクトリ上の現在のファイルを読む` | コミットしていない変更と、Git が管理していないファイルが、チャンクの本文になること。`commit` が `HEAD` の SHA になること。Git リポジトリの中にあるだけのディレクトリには `commit` を付けないこと |
| `include・exclude・classify を変えると、収集する場所・拡張子・保存先を変えられる` | 同梱の設定と違う `include`、`exclude`、`indexes`、`classify` で集められること。`classify` が `undefined` を返したファイルを登録しないこと。`classify` が `indexes` に無い名前を返したとき、`include` に一致するファイルが無いとき、`root` のディレクトリが無いときに、エラーになること |
| `長いセクションは 1800 文字以内に追加分割し、10KiB を超える metadata は登録前に検出する` | 1800 文字を超える区間が、1800 文字以内の複数のチャンクになること。同じ ID のチャンクを 1 件にすること。10 KiB を超える metadata でエラーになること |

`index.test.ts` には、次の 3 つのテストがある。

| テスト | 確かめること |
| --- | --- |
| `設定から SPEC §10・§33 と同じ形の wrangler.jsonc を作る` | `wranglerConfig` が返す、Worker の名前、`main`、バインディング、`vars` の値 |
| `buildIndexes は 16 件ずつ Embedding し、Index ごとの NDJSON を書き出す` | 環境変数が無いときのエラー。リクエストの URL と `Authorization` ヘッダー。`docs` の 1 件のチャンクを 1 回で、`source` の 20 件のチャンクを 16 件と 4 件の 2 回で送ること。Embedding する文字列。NDJSON の内容と、表示する件数 |
| `Embedding API のエラーは登録を止め、書きかけの NDJSON を残さない` | 呼び出しが失敗すると `buildIndexes` がエラーを投げること。処理中だった Index のファイルが、前回の内容のまま残ること |

## 生成されるファイルと秘密の値の置き場所

次のファイルは、どれも `rag.config.ts` と同じディレクトリに作られる。
どれも `.gitignore` に書いてあり、Git では管理しない。

| ファイル | 作る処理 | 内容 |
| --- | --- | --- |
| `wrangler.jsonc` | `setup.sh` | Worker の名前、バインディング、`vars` |
| `.env` | `setup.sh`（値が空の状態で作る） | 登録のスクリプトが Workers AI を呼び出すための、アカウント ID と API トークン |
| `.dev.vars` | `setup.sh`（`RAG_API_KEY` だけ値を入れて作る） | `wrangler dev` で起動した Worker に渡す、秘密の値 |
| `data/<Index 名>.ndjson` | `pnpm run index` | Vectorize に保存する ID、metadata、ベクトル |

Cloudflare にデプロイした Worker は、`.dev.vars` を読まない。
デプロイした Worker に渡す秘密の値は、`wrangler secret put <名前>` コマンドで Cloudflare に保存する。
API キーの値を、`wrangler.jsonc` の `vars` やソースコードに書く箇所は無い。

## SPEC のサンプルコードから変えた点

SPEC は、各節にサンプルコードを載せている。
この節は、設定、セットアップ、登録について、SPEC のサンプルコードとこの実装を比べて見つかった違いを挙げる。
見つかった違いは、次の表と、表のあとの 2 つの補足に書いたものである。
Worker のコードについての違いは、[Hono RAG API の処理とテスト例](./rag-api.md#spec-のサンプルコードから変えた点) に挙げてある。

| 対象 | SPEC のサンプル | この実装 | 変えた理由 |
| --- | --- | --- | --- |
| 言語 | JavaScript | TypeScript | 型検査で誤りを見つけるため |
| 配置 | `src/` と `scripts/` | `app/src/` と `app/scripts/` | 実装のコードを 1 つのディレクトリの下に置くため |
| Node.js のバージョン | 22 以上 | 22.18 以降 | `.ts` ファイルを直接実行する機能を、Node.js が標準で有効にしているのが 22.18 以降だから |
| 収集元のディレクトリごとに変える値 | 各ファイルの中に書いてある | `rag.config.ts` に書き、`wrangler.jsonc` はそこから生成する | 別のディレクトリを収集元にするときに書き換えるファイルを、`rag.config.ts` だけにするため |
| ファイルの列挙 | `git ls-files` | ディレクトリに対する glob | Git で管理していないディレクトリも収集元にするため |
| ファイルを集めるときの、拡張子の大文字と小文字 | 区別しない | Linux では区別し、macOS と Windows では区別しない | Node.js の `fs.globSync` の動作による |
| シンボリックリンク | リンクの先の内容を読む | 読まない | リンクの先が `root` の外にあるファイルを登録しないため |
| `commit` | 必ず記録する | `root` が Git リポジトリのときだけ記録する | Git リポジトリではないディレクトリも収集元にするため |
| ID の計算に使うリポジトリ名 | コマンドの引数に書いたパス | `root` のディレクトリ名 | 同じディレクトリを別の書き方のパスで指定しても、同じ ID になるようにするため |
| 同じ ID のチャンク | すべて Embedding し、Vectorize に保存した時点で 1 件になる | Embedding の前に 1 件にする | 同じ文字列を 2 回 Embedding しないため |
| 区切り方の選択 | 保存先が `docs` なら見出しで、それ以外なら文で区切る | 拡張子で選ぶ | `classify` を別の関数に変えても、Markdown は見出しで、JavaScript と TypeScript は文で区切るようにするため |
| MDX として解析できないファイル | エラーになり、登録の全体が終了する | Markdown として解析し直す | 1 つのファイルの構文の誤りで、登録の全体を終了させないため |
| metadata の大きさの検査 | Embedding のあと | Embedding の前 | 検査で終了する実行に、Embedding の料金を発生させないため |
| `.env` の変数名 | `CF_ACCOUNT_ID`、`CF_API_TOKEN` | `WORKERS_AI_ACCOUNT_ID`、`WORKERS_AI_API_TOKEN` | 補足 1 に書く |
| AI モデルの名前と `LLM_MODE` | 手元のマシンで動かすときは `.dev.vars` に書く | 常に `wrangler.jsonc` の `vars` に書く | 同じ値を `.dev.vars` と `wrangler.jsonc` の 2 か所に書かないため |
| `setup.sh` の内容 | 依存パッケージの追加、`wrangler login`、3 つの Index の作成、ディレクトリの作成を行う。Index の作成は初回だけ実行する。`wrangler.jsonc`、`.env`、`.dev.vars` は手で書く | 「セットアップの処理」の節の 1 から 6 を行う。何度実行してもよい | `rag.config.ts` を書き換えたあとに同じコマンドを実行すれば、`wrangler.jsonc` と Index が新しい設定に合うようにするため |
| 登録のコマンド | `node --env-file=.env scripts/index.mjs <ディレクトリ>` と `bash scripts/upload.sh` | `pnpm run index` と `pnpm run upload` | 収集元のディレクトリと Index 名を、引数ではなく `rag.config.ts` から読むため |

補足 1 は、`.env` の変数名を変えた理由である。
Wrangler は、実行したディレクトリにある `.env` を読み込み、書いてある変数を環境変数として使う。
Wrangler は、環境変数 `CLOUDFLARE_API_TOKEN` があると、`wrangler login` で受け取った認証情報の代わりに、その値を API トークンとして使う。
`CF_API_TOKEN` は、Wrangler が `CLOUDFLARE_API_TOKEN` の古い名前として受け付ける名前である。
このため、`.env` の変数名を SPEC のままにすると、Wrangler は、Workers AI の AI モデルを実行できるだけのトークンで、Index の作成、ベクトルの保存、Worker のデプロイを行おうとする。
そのトークンでは実行できない操作なので、これらの操作は失敗する。
`WORKERS_AI_ACCOUNT_ID` と `WORKERS_AI_API_TOKEN` は、Wrangler が自身の設定として読まない名前である。
この名前に変えたので、Wrangler は `wrangler login` で受け取った認証情報を使う。

補足 2 は、ファイルの列挙を glob に変えたことで生じる違いである。
`git ls-files` は、Git が管理しているファイルだけを列挙する。
glob は、Git が管理していないファイルも列挙する。
また、同梱の設定の `include` は、名前がドットで始まるディレクトリの中のファイルに一致しない。
Hono のリポジトリのコミット `717dc17`（タグ `v4.13.23`）で、次の 2 つのファイルの集合を比べた。

- `git ls-files` が列挙したファイルのうち、SPEC §14 の拡張子の条件に一致し、除外の条件に一致しないもの。
- この実装が、同梱の設定で集めたファイル。

1 つ目の集合は 472 ファイル、2 つ目の集合は 471 ファイルだった。
違いは `.github/pull_request_template.md` の 1 ファイルだけで、このファイルは 1 つ目の集合だけに入っていた。

## 最小の実装のままにしている点

SPEC §57 は、本番で運用する前に追加する項目を 20 個挙げている。
この実装は、そのうち `自動テスト` を追加し、残りの 19 個を追加していない。
次の動作は、その 19 個に含まれる項目を追加していないことから生じる。
各項目の先頭に、追加していない SPEC §57 の項目の名前を書く。

- `変更・削除されたベクトルの管理` と `差分Embedding` を追加していない。
  このため、ファイルを変更または削除してから登録し直しても、変更前の内容から作ったチャンクは Vectorize に残る（SPEC §49）。
  登録は upsert だけを行い、ベクトルを削除しないからである。
  ID はチャンクの本文を含めて計算するので、本文が変わったチャンクは新しい ID で追加され、変更前の ID のチャンクは置き換えられずに残る。
  残ったチャンクを取り除くには、Index を削除して作り直してから、登録し直す。
  手順は [README の「登録し直すときの注意」](../README.md#登録し直すときの注意) にある。
- `APIリトライ` を追加していない。
  このため、Embedding の呼び出しが失敗しても、やり直さない。
  失敗した時点で `pnpm run index` は終了するので、原因を取り除いてから、もう一度 `pnpm run index` を実行する。
- `小さすぎるチャンクの結合` を追加していない。
  このため、1 行の import 文のような短い文も、1 つのチャンクになる。
- `Markdown親見出しの継承` を追加していない。
  このため、見出しごとの区間には、その見出しより上のレベルの見出しの文字列が入らない。
- `Jev充足度判定失敗時の詳細なフォールバック` と `ClaudeとWorkers AIの障害時切り替え` を追加していない。
  このため、回答の処理の 2 から 7 で AI モデルの呼び出しが失敗したとき、Worker は、別の AI モデルや別の手順を試さずに、HTTP 500 を返す（SPEC §38）。

次の 2 つは、SPEC §57 の項目ではないが、この実装が最小の実装のままにしている点である。

- 拡張子が Markdown、JavaScript、TypeScript のどれでもないファイルは、区切らずに、文字数だけで分割する。
  SPEC §8 は、TypeScript と JavaScript 以外の言語のソースコードを、対象にしていない。
- Markdown の先頭に書く YAML の front matter（`---` で囲んだ設定）を、設定として解析しない。
  front matter の文字列は、Markdown の本文として解析され、チャンクに入る。
