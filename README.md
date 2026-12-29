# base-rag-api

設定ファイルに書いたディレクトリにあるファイルの内容をもとに、質問に回答する HTTP API の実装です。

このリポジトリには、次の 2 つの構成が入っています。

| 構成 | 場所 | 説明している資料 |
| --- | --- | --- |
| 開発用の API。共有キーで認証する | `app/` | この README と [現行実装の資料](./docs/README.md#現行実装) |
| 本番用の構成。認証、予算の管理、監査記録、監視を加えた 5 つの Worker | `workers/`、`scripts/production/` | [本番構成の資料](./docs/README.md#本番構成) |

本番用の構成は、Cloudflare のゾーン Free と Workers Paid で運用します。
端末で `bash scripts/production/setup.sh` を 1 回実行すると、リソースの作成から Worker のデプロイ、公開した URL の確認までが順に進みます。
値の入力や手での操作が必要な所では、スクリプトが案内を表示し、済むのを待ってから続きへ進みます。
構成を決めた理由は [01　本番構成と、その構成にした理由](./docs/本番構成/01_構成と選んだ理由.md)、構築の手順は [02　構築の手順](./docs/本番構成/02_構築の手順.md)、公開したあとの操作は [03　運用の操作](./docs/本番構成/03_運用の操作.md) にあります。
もとにした設計は、[00　まず読む図解 PDF（全 13 ページ）](./docs/Cloudflare本番設計/00_まず読む_Cloudflare本番設計.pdf) と [01　全体像と目次](./docs/Cloudflare本番設計/01_全体像と目次.md) で確認できます。

本番用の構成は、実際の Cloudflare アカウントではまだ動かしていません。
確かめた範囲は [確かめていないこと](./docs/本番構成/01_構成と選んだ理由.md#確かめていないこと) に書いています。

この README では、開発用の API の実装とセットアップ手順を説明します。

大量のデータから学習した結果を使って、入力から出力を計算するプログラムを、**AI モデル**と呼びます。
AI モデルのうち、文章を入力すると文章を出力するものを **LLM**（大規模言語モデル）と呼びます。
この実装は、検索と、回答の文の生成に、AI モデルを使います。

この実装は、質問を受け取ると、質問と意味が近い文章をファイルの中から検索します。
続いて、質問と、見つかった文章を LLM に入力し、LLM が出力した文章を回答の文にします。
検索した文章を LLM に入力して回答の文を出力させるこの方式は、**RAG**（Retrieval-Augmented Generation）と呼ばれます。

この README は、TypeScript、Node.js、HTTP、JSON、Git、シェルを使ったことがある読者に向けて書いています。
それ以外の用語は、初めて使う箇所で説明します。

[SPEC.md](./SPEC.md) は、この実装のもとになった設計書です。
文中の「SPEC §10」のような表記は、SPEC.md の節の番号を指します。
SPEC.md を読んでいなくても、この README の手順は実行できます。

## この実装が行う 2 つの処理

この実装が行う処理は、2 つに分かれます。
ファイルの内容を検索できる形で保存する処理を、**登録**と呼びます。
質問を受け取って回答の文を返す処理を、**回答の処理**と呼びます。

登録は、手元のマシンでコマンドを実行して行います。
登録のコマンドは、次の 1 から 4 を順に行います。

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

回答の処理は、Cloudflare（クラウドサービスを提供する事業者）のサーバーに配置して動かすプログラムが行います。
このプログラムは、動作を確かめるために、手元のマシンで動かすこともできます。
このプログラムに HTTP リクエストを送るプログラムを、以降**クライアント**と呼びます。
このプログラムは、質問が入った HTTP リクエストをクライアントから受け取るたびに、次の 1 から 7 を順に行います。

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

最後に、回答の文と、残したチャンクのもとになったファイルのパスを含む JSON を、クライアントに返します。
クライアントがリクエストで指定したときは、7 で LLM が出力している途中の文を、出力された順に、複数回に分けてクライアントに送ります。
指定のしかたは、「API の呼び出し方」の節に書いてあります。

このリポジトリには、内容を書き込んだ状態の `rag.config.ts` が入っています。
以降、その内容を**同梱の設定**と呼びます。

この実装は、次のサービスとツールを使います。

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

Hono という名前は、この README に 2 つの役割で現れます。
1 つは、上の表にある、Worker が使う Web フレームワークです。
もう 1 つは、収集元のディレクトリに置くファイルの例です。
SPEC が Hono のリポジトリを例に使っているので、同梱の設定も、Hono のリポジトリを収集元のディレクトリにしています。
2 つの役割のあいだに依存関係は無く、収集元のディレクトリを別のディレクトリに変えても、Worker は Web フレームワークの Hono を使い続けます。

実装の詳しい説明は、次の 2 つの文書にあります。

- [全体構成とデータ登録](./docs/現行実装/01_全体構成とデータ登録.md)：ファイルの配置、設定ファイルから生成されるもの、登録の詳細
- [Hono RAG API の処理とテスト例](./docs/現行実装/02_回答処理とAPIのテスト.md)：回答の処理の詳細、API の実行を許可するかどうかの判定、応答の形式、テスト

## 必要なもの

サービスの API を呼び出すときに送る秘密の文字列を、**API キー**と呼びます。
サービスは、送られた API キーから、呼び出したアカウントを識別します。

| 必要なもの | 用途と条件 |
| --- | --- |
| Node.js 22.18 以降 | 登録のコマンドと Wrangler の実行。登録のコマンドは、TypeScript のファイルを Node.js で直接実行する。Node.js がこの機能を標準で有効にしているのは、22.18 以降である |
| pnpm | Node.js のパッケージマネージャー。`pnpm run index` などのコマンドの実行に使う。`setup.sh` だけを実行するときは無くてもよい。無いときは、`setup.sh` が `npx` で取得して、依存パッケージのインストールに使う |
| Git | このリポジトリと、Hono のリポジトリの取得 |
| Bash | セットアップのスクリプト `setup.sh` の実行。Windows では、WSL（Windows の中で Linux を動かす機能）か Git Bash（Git for Windows に付属する Bash）を使う |
| Cloudflare のアカウント | Cloudflare Workers、Vectorize、Workers AI の利用。SPEC §10 は、Workers Paid プラン（Cloudflare Workers の有料プラン）を契約済みであることを前提にしている。無料プランで動くかは確かめていない |
| Vercel AI Gateway の API キー | Jev の呼び出し。作り方は、`setup.sh` が入力を求めるときに表示する |
| Anthropic の API キー | Claude の呼び出し。作り方は、`setup.sh` が入力を求めるときに表示する。回答の文を常に Workers AI の LLM で生成する設定にしたときは要らない |

## 設定ファイル rag.config.ts の項目

収集元のディレクトリごとに変える値は、リポジトリの直下にある設定ファイル `rag.config.ts` に書きます。
同梱の設定は、`repositories/hono` に置いた Hono のリポジトリを収集元のディレクトリにします。
同梱の設定のまま試す場合は、この節を読み飛ばして「セットアップからデプロイまで」の節に進めます。

記号を使ってファイルのパスの集合を表す書き方を、**glob** と呼びます。
glob では、`*` は `/` を含まない任意の文字列に、`**` は 0 個以上のディレクトリに、`{a,b}` は `a` か `b` に一致します。
たとえば `docs/**/*.md` は、`docs` ディレクトリの配下にある、拡張子が `md` のファイルを表します。
設定ファイルの項目のうち、収集するファイルを表す `include` と、収集しないファイルを表す `exclude` は、glob で書きます。

| 項目 | 内容 | 同梱の設定の値 |
| --- | --- | --- |
| `name` | プロジェクト名。Worker の名前と、Vectorize に作る Index の名前の一部になる | `oss` |
| `root` | 収集元のディレクトリ。絶対パスか、`rag.config.ts` があるディレクトリからの相対パスで書く | `repositories/hono` |
| `repository` | 収集元のディレクトリにファイルが 1 つも無いときに、`setup.sh` が取得する Git リポジトリの URL。書かなくてもよい | `https://github.com/honojs/hono.git` |
| `include` | 収集するファイルを表す glob の配列。`root` からの相対パスと照合する | `**/*.{md,mdx,ts,tsx,js,jsx,mts,cts,mjs,cjs}` |
| `exclude` | 収集しないファイルを表す glob の配列。`include` に一致したファイルも、`exclude` に一致すれば収集しない | `**/{node_modules,dist,build,vendor}/**` と `**/*.min.js` |
| `indexes` | Index の一覧。キーが Index の名前で、値は、その Index を検索する必要があるかを Jev に判定させる問いの文 | `docs`、`source`、`tests` の 3 つ |
| `classify` | ファイルの `root` からの相対パスを受け取り、そのファイルのチャンクを保存する Index の名前を返す関数。`undefined` を返したファイルは登録しない | `app/scripts/classify.ts` の関数 |
| `llm.mode` | 回答の文を生成する LLM の選び方。`auto` は、難易度が高いと Jev が判定した質問に Claude を使い、それ以外の質問に Workers AI の LLM を使う。`cloudflare` は常に Workers AI の LLM を、`claude` は常に Claude を使う | `auto` |
| `llm.cloudflare` | Workers AI で回答の文を生成するときの、LLM のモデル名 | `@cf/openai/gpt-oss-20b` |
| `llm.claude` | Claude で回答の文を生成するときのモデル名 | `claude-sonnet-4-6` |

以降、`indexes` のキー（同梱の設定では `docs`、`source`、`tests`）を **Index 名**と呼びます。
Worker の名前と、Vectorize に作る Index の名前は、`name` と Index 名から決まります。

| 決まるもの | 規則 | 同梱の設定の場合 |
| --- | --- | --- |
| Worker の名前 | `<name>-rag` | `oss-rag` |
| Vectorize に作る Index の名前 | `<name>-<Index 名>` | `oss-docs`、`oss-source`、`oss-tests` |

同梱の設定の `classify` は、次の規則を上から順に調べ、最初に当てはまった Index 名を返します。
大文字と小文字は区別しません。

| 順 | 条件 | 返す Index 名 |
| --- | --- | --- |
| 1 | パスが `.md` か `.mdx` で終わる | `docs` |
| 2 | ファイルが、`__tests__`、`test`、`tests`、`spec`、`specs`、`__snapshots__` のいずれかの名前のディレクトリの配下にある。そのディレクトリの直下でなくてもよい | `tests` |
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
  収集元のディレクトリからファイルまでの途中にあるディレクトリがシンボリックリンクであるファイルも、集めない。
- 拡張子が `.md` か `.mdx` のファイルは、見出しごとに区切ってから、1800 文字以内に分割する。
- 拡張子が `.js`、`.ts`、`.cjs`、`.mjs`、`.cts`、`.mts`、`.jsx`、`.tsx` のいずれかのファイルは、最上位の文ごとに区切ってから、1800 文字以内に分割する。
  最上位の文は、ほかの文やブロックの中に入っていない文で、import 文、関数宣言、クラス宣言、変数宣言がその例である。
- それ以外の拡張子のファイルは、区切らずに、文字数だけで 1800 文字以内に分割する。

設定を書き換えたあとは、`./setup.sh` をもう一度実行します。
`setup.sh` は、設定から Wrangler の設定ファイルを作り直し、Vectorize にまだ無い Index を作成し、ファイルを登録し直して、Worker をデプロイし直します。
`setup.sh` は Index を削除しません。
このため、設定から消した Index と、Index 名を変える前の Index は、Vectorize に残ります。

## セットアップからデプロイまで

### 1. このリポジトリを取得する

```bash
git clone https://github.com/maronnjapan/base-rag-api.git
cd base-rag-api
```

同梱の設定のまま試す場合は、このまま手順 2 に進みます。
収集元のディレクトリにする Hono のリポジトリは、`setup.sh` が取得します。
別のディレクトリを収集元のディレクトリにする場合は、「設定ファイル rag.config.ts の項目」の節に従って `rag.config.ts` を書き換えてから、手順 2 に進みます。

### 2. setup.sh を実行する

```bash
./setup.sh
```

`setup.sh` は、依存パッケージをインストールしてから、次の 8 つの処理を上から順に実行します。
利用者の操作が必要な所では、値を取得するページと操作を表示し、入力を受け取ってから続きへ進みます。

| 順 | 処理 | 利用者の操作 |
| --- | --- | --- |
| 1 | Wrangler が Cloudflare にログインしているかを調べ、ログインしていなければ `wrangler login` を実行する。`wrangler login` はブラウザーを開く | 開いたページで、Cloudflare のアカウントの操作を Wrangler に許可する。使えるアカウントが複数あるときは、番号で選ぶ |
| 2 | 収集元のディレクトリにファイルが無ければ、設定ファイルの `repository` に書いた Git リポジトリの最新のコミットを取得する | `repository` を書いていないときと、取得できなかったときは、ファイルを置くか、Git リポジトリの URL を入力する |
| 3 | Wrangler の設定ファイル `wrangler.jsonc` を書き出し、設定にある Index のうち、Vectorize にまだ無いものを作成する | なし |
| 4 | Worker に渡す API キーをそろえ、`.dev.vars` に保存する。入力された API キーは、そのサービスに問い合わせて、受け付けられるかを確かめる | Vercel AI Gateway と Anthropic の API キーを作り、入力する |
| 5 | ファイルをチャンクに分割し、Workers AI で Embedding する | Wrangler の認証情報で Workers AI を呼び出せないときだけ、Workers AI の API トークンを作り、入力する |
| 6 | 5 の結果を、Vectorize の各 Index に送る | なし |
| 7 | `.dev.vars` の API キーと一緒に、Worker をデプロイする | なし |
| 8 | デプロイした API に質問を 1 件送り、回答が返ることを確かめる | なし |

`wrangler.jsonc` には Worker の名前、Worker から Workers AI と Vectorize の各 Index を呼び出すための指定、Worker に渡す設定値が入ります。
Worker に渡す設定値は Index の一覧、`llm.mode` の値、2 つの LLM のモデル名です。

5 の Embedding には Workers AI の料金がかかります。
Embedding に使うモデル `@cf/baai/bge-m3` の料金は、入力 100 万トークン（モデルが文章を数える単位）ごとに 0.012 USD で、アカウントごとに 1 日の無料枠があります（[Workers AI の料金](https://developers.cloudflare.com/workers-ai/platform/pricing/)）。
Hono のリポジトリでコミット `717dc17`（タグ `v4.13.23`）をチェックアウトした状態で実行すると、チャンクの件数は、`docs` が 96 件、`source` が 2878 件、`tests` が 2289 件になります。
`setup.sh` は最新のコミットを取得するので、件数はこの例と一致しないことがあります。

すべての処理が終わると、API の URL と、質問を送るコマンドが表示されます。
デプロイした Worker はチャンクの本文を Vectorize から読み、手元のマシンにあるファイルを読みません。
このため、手元のマシンを停止していても、Worker は回答の文を返します。

#### もう一度実行したとき

`setup.sh` は、何度実行しても構いません。
途中で失敗したときも、原因を直してもう一度実行すると、済んでいる処理の結果を使って続きから進みます。

- 作成済みの Index と、入力済みの API キーは、そのまま使う。
- `wrangler.jsonc` は、現在の `rag.config.ts` の内容で上書きする。
- 前回と ID が違うチャンクだけを Embedding する。
  ID は収集元のディレクトリの名前、ファイルのパス、チャンクの本文の 3 つから計算している。
- ベクトルは、送る内容が前回と違う Index にだけ送る。
- 収集元のディレクトリにファイルがあれば、Git リポジトリを取得し直さない。
  最新のファイルを登録するには、`git -C repositories/hono pull` のように、収集元のディレクトリを更新してから実行する。

#### 秘密の値を保存するファイル

`setup.sh` は、他人に知らせてはならない値を、`.env` と `.dev.vars` という 2 つのファイルに保存します。
以降、これらの値を**秘密の値**と呼びます。
どちらも 1 行に `変数名=値` を 1 つ書くテキストファイルで、作成した利用者だけが読み書きできます。
`.gitignore` に書いてあるので、Git には入りません。

| ファイル | 変数 | 値 |
| --- | --- | --- |
| `.env` | `WORKERS_AI_ACCOUNT_ID` | Cloudflare のアカウント ID。`setup.sh` が書き込む |
| `.env` | `WORKERS_AI_API_TOKEN` | Workers AI を呼び出すための Cloudflare の API トークン。API トークンは、Cloudflare の API を呼び出すときに送る秘密の文字列で、実行できる操作がトークンごとに決まっている。処理 5 で入力したときだけ保存する |
| `.dev.vars` | `AI_GATEWAY_API_KEY` | Vercel AI Gateway の API キー |
| `.dev.vars` | `ANTHROPIC_API_KEY` | Anthropic の API キー。`llm.mode` が `cloudflare` のときは要らない |
| `.dev.vars` | `RAG_API_KEY` | クライアントが、この実装の API を呼び出すときに送る API キー。Worker は、クライアントが送った値がこの値と一致するリクエストだけを処理する。`setup.sh` がランダムな値を生成する |

Index の作成、ベクトルの保存、Worker のデプロイには Wrangler を使います。
Wrangler は `.env` の API トークンではなく `wrangler login` で Cloudflare から受け取った認証情報を使います。

API キーを変えるときは、`.dev.vars` の値を書き換えて、`./setup.sh` をもう一度実行します。

#### 端末から実行できないとき

CI のように、入力を受け付けない環境では、`setup.sh` は質問をせず、足りない値を表示して終了します。
次の環境変数で値を渡すと、質問なしで最後まで進みます。

| 環境変数 | 値 |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | Wrangler が使う API トークン |
| `CLOUDFLARE_ACCOUNT_ID` | 使えるアカウントが複数あるときの、アカウント ID |
| `AI_GATEWAY_API_KEY`、`ANTHROPIC_API_KEY` | API キー |
| `WORKERS_AI_API_TOKEN` | `CLOUDFLARE_API_TOKEN` のトークンで Workers AI を呼び出せないときの、API トークン |

### 3. 手元のマシンで Worker を起動する

デプロイする前に手元のマシンで動作を確かめるときは、`--no-deploy` を付けて `setup.sh` を実行します。
`--no-deploy` を付けると、処理 7 と 8 を実行せずに終了します。

```bash
./setup.sh --no-deploy
```

続いて、Worker を手元のマシンで起動します。

```bash
pnpm exec wrangler dev
```

`wrangler dev` は、Worker を手元のマシンで起動し、`http://localhost:8787` でリクエストを受け付けます。
起動した Worker には `.dev.vars` の値が渡されます。
Worker のコードは手元のマシンで動きますが、Workers AI と Vectorize の呼び出しは、Cloudflare 上のサービスに送られます。
`wrangler.jsonc` で、この 2 つのサービスの呼び出しに `remote: true` を指定しているからです。
`remote: true` は、`wrangler dev` で起動した Worker からの呼び出しを、Cloudflare 上のサービスに送る指定です。
したがって、起動した Worker が検索するのは、`setup.sh` が Vectorize に保存したベクトルです。

次のコマンドで質問を送ります。
`<RAG_API_KEY の値>` は、`.dev.vars` の `RAG_API_KEY` の値に置き換えます。

```bash
curl -X POST http://localhost:8787/rag \
  -H "Authorization: Bearer <RAG_API_KEY の値>" \
  -H "Content-Type: application/json" \
  -d '{"query":"ミドルウェアの内部実装を教えて"}'
```

### 4. 登録とデプロイを別々に実行する

`setup.sh` の処理のうち、Embedding、ベクトルの送信、デプロイは、次のコマンドで 1 つずつ実行できます。
どのコマンドも、`setup.sh` が書き出した `wrangler.jsonc` か `.env` を使うので、`setup.sh` を 1 回実行したあとに使います。

```bash
pnpm run index
pnpm run upload
pnpm exec wrangler deploy
```

`pnpm run index` は、`rag.config.ts` に従ってファイルを集め、チャンクに分割し、すべてのチャンクを Embedding し直します。
続いて、各チャンクの ID、本文、ファイルのパス、ベクトルを含むデータを、Index ごとのファイルに書き出します。
同梱の設定では `data/docs.ndjson`、`data/source.ndjson`、`data/tests.ndjson` の 3 つです。

`pnpm run upload` は、書き出したファイルの内容を、Wrangler を使って Vectorize の各 Index に送ります。
Vectorize は、同じ ID のベクトルが Index にあれば置き換え、無ければ追加します。
Vectorize は、送信が終了した時点では、受け取ったベクトルの Index への書き込みを終えていないことがあります。
このため、送信した直後は、保存したチャンクがまだ検索の結果に現れないことがあります。
次のコマンドは `oss-docs` に書き込み済みのベクトルの件数を `vectorCount` として表示します。

```bash
pnpm exec wrangler vectorize info oss-docs
```

`wrangler deploy` は、`.dev.vars` を読みません。
`setup.sh` でデプロイしたときに Cloudflare に保存した秘密の値は、そのあと `wrangler deploy` を実行しても残ります。
秘密の値を変えるときは、`setup.sh` を使います。

## API の呼び出し方

Worker が処理するリクエストは、`POST /rag` だけです。
`Authorization` ヘッダーに `Bearer <RAG_API_KEY の値>` を付け、本文の JSON の `query` に質問を書きます。
`query` は、空白以外の文字を含む、4000 文字以下の文字列でなければなりません。
文字数は、JavaScript の文字列の `length` で数えます。

回答の文を生成できたとき、Worker は次の形の JSON を HTTP 200 で返します。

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
| `answer` | 回答の文。Worker は、各チャンクに `sources` の `ref` と同じ番号を付けて LLM に入力し、根拠にしたチャンクの番号を回答の文に書くように指示している。番号を書く形式は指示していないので、例の `[1]` と同じ形になるとは限らない |
| `provider` | 回答の文を生成したサービス。Workers AI なら `cloudflare`、Claude なら `claude` |
| `complexity` | Jev が判定した難易度。`low`、`medium`、`high` のいずれか |
| `indexes` | 検索した Index の Index 名 |
| `sources` | Rerank で残したチャンクの一覧。回答の文を生成したときは、LLM に入力したチャンクの一覧と同じである。`ref` は 1 から始まる Rerank の順位、`path` は収集元のディレクトリからの相対パス、`kind` は Index 名である。`commit` は、登録を実行した時点で、収集元のディレクトリの `HEAD` が指していたコミットの SHA である。`commit` は、収集元のディレクトリが Git リポジトリの最上位のディレクトリであるときだけ入る |

回答の処理の 7 で LLM を使わなかったとき、Worker は、`answer` が `回答に必要な資料が不足しています。` で、`provider` と `complexity` の無い JSON を、HTTP 200 で返します。
`indexes` と `sources` は、回答の文を生成できたときと同じ形で入ります。

### 回答の文を、出力された順に受け取る

ここまでに説明した応答では、Worker は、LLM が回答の文をすべて出力し終えてから、JSON を 1 回で返します。
クライアントは、LLM が出力を終えるまで、回答の文を受け取れません。

LLM のサービスは、出力している途中の文を、先頭から順に、複数の文字列に分けて返すこともできます。
この 1 つ 1 つの文字列を、以降**断片**と呼びます。
本文の JSON に `"stream": true` を加えると、Worker は、LLM のサービスから断片を受け取るたびに、その断片をクライアントに送ります。

サーバーが 1 つの HTTP 応答の本文を複数回に分けて送り、クライアントが届いた分から順に読む方式の 1 つを、**SSE**（Server-Sent Events）と呼びます。
`"stream": true` を加えたリクエストへの応答は、SSE の形式です。
SSE の応答は、`Content-Type` ヘッダーが `text/event-stream` で、本文は、空行で区切った**イベント**の並びです。
Worker が送るイベントは、イベントの名前を書いた `event:` の行と、データを書いた `data:` の行の、2 行からなります。
`data:` の行の内容は、どのイベントでも、1 つの JSON です。

次のコマンドは、手元のマシンで起動した Worker に、`"stream": true` を加えたリクエストを送ります。
`-N` は、curl が、受け取ったデータをためずに、届いた順に表示するようにする指定です。

```bash
curl -N -X POST http://localhost:8787/rag \
  -H "Authorization: Bearer <RAG_API_KEY の値>" \
  -H "Content-Type: application/json" \
  -d '{"query":"ミドルウェアの内部実装を教えて","stream":true}'
```

回答の文を生成できたとき、Worker は HTTP 200 で、次の形の本文を返します。

```text
event: delta
data: {"text":"ミドルウェアは"}

event: delta
data: {"text":"登録された順序で実行されます。[1][2]"}

event: result
data: {"answer":"ミドルウェアは登録された順序で実行されます。[1][2]","provider":"claude","complexity":"high","indexes":["source","tests"],"sources":[{"ref":1,"path":"src/compose.ts","commit":"git-commit-sha","kind":"source"},{"ref":2,"path":"src/compose.test.ts","commit":"git-commit-sha","kind":"tests"}]}

```

この本文は形式の例で、実際の応答の内容ではありません。
Worker が送るイベントは、次の 3 種類です。

| イベントの名前 | `data:` の行の内容 | 送る時点 |
| --- | --- | --- |
| `delta` | `{"text":"<断片>"}` | Worker が断片を 1 つ受け取るたび |
| `result` | 同じ質問を、`stream` を付けずに送ったときの応答の本文と、同じ形の JSON | 回答の処理が終わったとき |
| `error` | `{"error":"RAG request failed"}` | SSE の応答を返し始めたあとで、回答の処理が失敗したとき |

イベントの並びには、次の規則があります。

- 1 つの応答で、`result` と `error` は、どちらか一方が 1 回だけ送られ、それが最後のイベントになる。
- `result` が送られた応答では、`delta` の `text` を届いた順に連結した文字列が、`result` の `answer` と同じ文字列になる。
- 回答の処理の 7 で LLM を使わなかったときは、`text` が `回答に必要な資料が不足しています。` の `delta` を 1 つ送り、続けて `result` を送る。
- 回答の処理の 1 から 6 のあいだは、イベントを送らない。
  最初のイベントが届くのは、6 までが終わったあとである。

Worker が SSE で応答するのは、`stream` の値が、JSON の真偽値の `true` のときだけです。
`stream` が無いときと、値が真偽値の `true` 以外（たとえば、`false`、文字列の `"true"`、数値の `1`）であるときは、JSON を 1 回で返します。

### 失敗したときの応答

Worker は、表の上の行から順に条件を調べ、最初に当てはまった行の応答を返します。

| HTTP ステータス | 条件 | 応答の本文 |
| --- | --- | --- |
| 404 | メソッドが `POST` でない、またはパスが `/rag` でない | `404 Not Found` という文字列 |
| 401 | `Authorization` ヘッダーが無い、または値が `Bearer <RAG_API_KEY の値>` と一致しない。Worker に `RAG_API_KEY` が渡されていないときは、すべてのリクエストがこの行に当てはまる | `Unauthorized` という文字列 |
| 400 | 本文が JSON として読めない。または、`query` が、空白以外の文字を含む 4000 文字以下の文字列でない | `{"error":"Invalid query"}` |
| 500 | `stream` の値が `true` でないリクエストで、回答の処理の 2 から 7 のどこかで例外が発生した。AI モデルの呼び出しが失敗したときと、Vectorize の検索が失敗したときが、これに当たる。回答の処理の 1 での失敗は、この行に当てはまらない。1 に書いたとおり、すべての Index を選んで処理を続けるからである | `{"error":"RAG request failed"}` |

`stream` の値が `true` のリクエストでも、404、401、400 の行の条件と応答は、この表のとおりです。
Worker は、これらの条件を、SSE の応答を返し始める前に調べるからです。

`stream` の値が `true` のリクエストで、回答の処理の 2 から 7 のどこかで例外が発生したときは、Worker は 500 を返しません。
Worker は、回答の処理が終わるのを待たずに、HTTP 200 の応答を返し始めています。
HTTP ステータスは応答の先頭で送るので、返し始めたあとでは変えられません。
このため、Worker は、失敗を `error` イベントで伝えます。
回答の処理の 7 で、断片をいくつか送ったあとに例外が発生したときは、送り済みの `delta` のあとに `error` が続き、`result` は送られません。
このとき、送り済みの `delta` の `text` を連結した文字列は、回答の文の先頭の一部です。

## 別のプロジェクトに組み込む

このリポジトリのディレクトリを別のプロジェクトの中にコピーし、`rag.config.ts` を書き換えると、そのプロジェクトのディレクトリを収集元のディレクトリにできます。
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

- `defineConfig` は、受け取った設定を、変更せずに返す関数である。
  設定をこの関数に渡して書くと、TypeScript の型検査が、項目の名前の誤りと、値の型の誤りを報告する。
  型検査は、`pnpm check` というコマンドで実行する。
- `root` の `../..` は、`tools/rag/` から 2 つ上のディレクトリ、つまり対象のプロジェクトの直下を指す。
- `include` は、3 種類のファイルを集める。
  任意の深さのディレクトリにある拡張子が `md` のファイル、`api` の配下にある拡張子が `py` のファイル、`web/src` の配下にある拡張子が `ts` か `tsx` のファイルである。
- `exclude` の `tools/rag/**` は、`tools/rag/` にコピーしたこのリポジトリのファイルを集めないための指定である。
  この指定が無いと、`include` の `**/*.md` が、この README、`SPEC.md`、`docs/` の文書にも一致する。
- Worker の名前は `shop-rag` に、Vectorize に作る Index の名前は `shop-guides`、`shop-api`、`shop-web` になる。
- 拡張子が `py` のファイルは、区切らずに、文字数だけで分割する。
- `llm.mode` が `cloudflare` なので、回答の文は、常に Workers AI の `@cf/openai/gpt-oss-120b` で生成する。
  `llm.claude` の値は使わない。

`rag.config.ts` を書き換えたあとは、`tools/rag/` で `./setup.sh` を実行します。
収集元のディレクトリにはファイルがあるので、Git リポジトリの取得は行われません。

`classify` が `indexes` に無い名前を返すと、`pnpm run index` はエラーを表示して終了します。
この例のように、`classify` の中に Index 名を文字列で直接書いている場合は、`pnpm check` も、この誤りを報告します。
TypeScript が、`classify` が返す文字列の集合を `'guides' | 'api' | 'web'` と推論し、`indexes` のキーの集合がこれと一致しない設定をエラーにするからです。
同じ理由で、`indexes` に書いた Index 名を `classify` が返さない設定も、`pnpm check` でエラーになります。
`classify` の戻り値の型が `string` の場合（たとえば、戻り値の型を `string` と宣言した関数を `classify` に書いた場合）は、`pnpm check` はこのどちらの誤りも報告しません。
`pnpm run index` と `setup.sh` は、型検査を行わずに `rag.config.ts` を読みます。

## API の実行を許可する判定を変える

Worker は、`POST /rag` のリクエストを受け取るたびに、API の実行を許可するかどうかを 1 つの関数に判定させます。
この関数を**認可の判定関数**と呼びます。

認可の判定関数は、2 つの引数を受け取ります。
第 1 引数は、受け取った HTTP リクエストを表す `Request` オブジェクトです。
第 2 引数は、Cloudflare Workers が Worker に渡す `env` というオブジェクトです。
`env` には、次の 3 種類の値が入っています。

- 秘密の値。
  デプロイした Worker では、`setup.sh` が、デプロイするときに Cloudflare に保存した値である。
  `wrangler dev` で起動した Worker では、`.dev.vars` に書いた値である。
- `wrangler.jsonc` に書いてある設定値。
- Worker から Workers AI と Vectorize を呼び出すためのオブジェクト。

認可の判定関数は、許可するなら `true` を、拒否するならクライアントへ返す HTTP 応答（`Response` オブジェクト）を返します。

Worker は、`POST /rag` のリクエストを受け取ると、最初に認可の判定関数を呼びます。
戻り値が `true` のときだけ、本文の検証と回答の処理に進みます。
`true` でないときは、戻り値の HTTP 応答をクライアントに返し、本文の検証も回答の処理も実行しません。

どの関数を認可の判定関数にするかは、`app/src/worker.ts` の次の 2 行で決まります。

```ts
// app/src/worker.ts
import { apiKey, type Authorize } from './auth.ts'
// （この間の行は省略）
export default createApp(apiKey)
```

`createApp` は、引数に受け取った関数を認可の判定関数として呼ぶ Worker を作る関数です。
`apiKey` は `app/src/auth.ts` にある関数で、`Authorization` ヘッダーの値が `Bearer <RAG_API_KEY の値>` と一致するリクエストを許可します。
`Authorize` は、認可の判定関数の型です。

判定の方法を変えるには、新しい認可の判定関数を書き、上の 2 行を書き換えます。
次のコードは、新しい関数に `customAuthorize` という名前を付けて、`app/src/custom-auth.ts` というファイルに書いた場合の、書き換えたあとの行です。
`customAuthorize` と `custom-auth.ts` は説明のために付けた名前で、このリポジトリにはありません。

```ts
// app/src/worker.ts
import type { Authorize } from './auth.ts'
import { customAuthorize } from './custom-auth.ts'
// （この間の行は省略）
export default createApp(customAuthorize)
```

もとの import 文は、`apiKey` を import しない形に書き換え、新しい関数の import 文を足しています。
最後の行は、`createApp` に渡す関数を、`apiKey` から新しい関数に書き換えています。
こう書き換えると、Worker が呼ぶ認可の判定関数が、新しい関数になります。
`createApp` の中のコードは、引数に受け取った関数を呼び、`apiKey` という名前を使っていないからです。
その結果、新しい関数が `true` を返したリクエストだけが、本文の検証と回答の処理に進みます。

認可の判定関数は、第 1 引数から、リクエストの HTTP メソッド、URL、すべてのヘッダーを読めます。
このため、API キーの比較より多くの入力を使う検証も、認可の判定関数の中に書けます。

その例が、DPoP（RFC 9449）という方式の検証です。
この方式の説明に使う用語を、先に述べます。
同時に生成した、対になる 2 つのデータの一方を**秘密鍵**、もう一方を**公開鍵**と呼びます。
秘密鍵は持ち主だけが持ち、公開鍵は他者に渡します。
秘密鍵を使ってデータから計算した値を、**署名**と呼びます。
署名が、ある公開鍵と対になる秘密鍵で作られたものかどうかは、その公開鍵を使って検証できます。
秘密鍵を持たない者は、この検証に通る署名を作れません。
API を呼び出す権限を表す文字列を、**アクセストークン**と呼びます。

DPoP では、クライアントは、アクセストークンに加えて、自身の秘密鍵で作った署名を、リクエストごとに `DPoP` ヘッダーで送ります。
API を提供するサーバー（この実装では Worker）は、その署名が、アクセストークンの発行を受けたクライアントの秘密鍵で作られたことを検証します。
このため、アクセストークンだけを盗んだ第三者は、検証に通るリクエストを作れません。
このように、使えるクライアントを特定のクライアントに限ったアクセストークンを、**送信者制約付きトークン**と呼びます。

DPoP の検証に使うリクエストの内容は、HTTP メソッド、URL、`Authorization` ヘッダー、`DPoP` ヘッダーです。
認可の判定関数はこのすべてを読めるので、DPoP の検証を認可の判定関数として書けます。
このリポジトリには、DPoP を検証する認可の判定関数は入っていません。
認可の判定関数の書き方と、DPoP を検証する関数の形の例は、[認可の判定を変える仕組み](./docs/現行実装/02_回答処理とAPIのテスト.md#認可の判定を変える仕組み) にあります。

## 登録し直すときの注意

運用中の API で検索を継続したい場合は、削除前に [別の Index を準備して切り替える設計](./docs/Cloudflare本番設計/12-13_検索データの更新と段階公開.md#検索データを止めずに更新する) を参照してください。

`./setup.sh` を再実行したときと、`pnpm run index` と `pnpm run upload` を再実行したときの動作は、チャンクごとに次のように分かれます。

- 前回と同じファイルの同じ本文から作ったチャンクは、前回と同じ ID になり、Vectorize にあるベクトルを置き換える。
  ID を、収集元のディレクトリの名前、ファイルのパス、チャンクの本文の 3 つから計算しているからである。
- ファイルの変更によって本文が変わったチャンクは、新しい ID で追加される。
  変更前の本文から作ったチャンクは、Vectorize から削除されずに残る。
- 削除したファイルから作ったチャンクも、Vectorize から削除されずに残る。

変更前のチャンクと、削除したファイルのチャンクが残るのは、登録がベクトルの追加と置き換えだけを行い、削除を行わないからです。
SPEC §49 は、不要になったチャンクの削除を、未実装の項目として挙げています。
残ったチャンクを取り除くには、次のコマンドで Index を削除して作り直し、登録し直します。

```bash
pnpm exec wrangler vectorize delete oss-docs
pnpm exec wrangler vectorize delete oss-source
pnpm exec wrangler vectorize delete oss-tests
./setup.sh
```

Index を削除してから、登録し直したベクトルの書き込みが終わるまでのあいだ、Worker はその Index からチャンクを取り出せません。
このあいだに Worker が受け取ったリクエストへの応答は、実際の Cloudflare では確かめていません。
Vectorize の検索が失敗した場合の応答は、「API の呼び出し方」の表の 500 の行のとおりです。

## 外部のサービスに送られるデータ

| 処理 | 送り先 | 送るデータ |
| --- | --- | --- |
| 登録の Embedding | Workers AI | チャンクのパスと本文 |
| 登録の保存 | Vectorize | チャンクの ID、パス、本文、ベクトル、Index 名、収集元のディレクトリの名前、コミットの SHA |
| 検索する Index の選択 | Jev（Vercel AI Gateway 経由） | 質問、Index 名、`rag.config.ts` の `indexes` に書いた問いの文 |
| 質問の Embedding | Workers AI | 質問 |
| 検索 | Vectorize | 質問のベクトル |
| Rerank | Workers AI | 質問と、検索で取り出したチャンクのパスと本文 |
| チャンクだけで質問に答えられるかの判定と、難易度の判定 | Jev（Vercel AI Gateway 経由） | 質問と、Rerank で残したチャンクのパス、本文、Index 名、収集元のディレクトリの名前、コミットの SHA |
| 回答の文の生成 | Workers AI または Claude（Anthropic の API） | 質問と、Rerank で残したチャンクのパス、本文、Index 名、収集元のディレクトリの名前、コミットの SHA |

機密のファイルを収集元のディレクトリに置くときは、各サービスがデータを利用する条件と保持する条件を確認してください。

## 開発時の確認

```bash
pnpm check
pnpm test
```

`pnpm check` は、TypeScript の型検査を実行します。
`pnpm test` は、`app/test/` にあるテストを実行します。
テストは、Cloudflare、Vercel AI Gateway、Anthropic の API への通信を、決まった応答を返す関数に置き換えて実行します。
Wrangler はテスト用の偽のコマンドに置き換えます。
そのため、アカウントや API キーが無くても実行できます。

`workers/` を変更したときは、次のコマンドも実行します。

```bash
pnpm check:workers
pnpm test:workers
pnpm build:workers
```

`pnpm check:workers` は、5 つの Worker の型検査を実行します。
`pnpm test:workers` は、Worker ごとのテストと、Worker をつないだテスト（`workers/e2e`）を実行します。
`pnpm build:workers` は、5 つの Worker を `cf build` でビルドします。
この 3 つも、Cloudflare のアカウントが無くても実行できます。

`scripts/production/` を変更したときは、次のコマンドも実行します。

```bash
pnpm test:production
```

`pnpm test:production` は、本番環境を構築するスクリプトのテストを実行します。
`cf` と `curl` をテスト用の偽のコマンドに置き換えて実行するので、Cloudflare のアカウントが無くても実行できます。
