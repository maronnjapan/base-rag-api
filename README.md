# base-rag-api

指定したディレクトリのファイルを検索し、根拠にしたファイルを添えて回答する RAG API です。
[SPEC.md](./SPEC.md) の設計を TypeScript と Hono で実装し、対象ごとに変わる値を `rag.config.ts` にまとめています。

ファイルの収集、チャンク分割、Embedding、Vectorize への登録は手元のマシンで実行します。
検索先の判定、検索、回答生成は Cloudflare Workers 上で動きます。

- [全体構成とデータ登録](./docs/architecture.md)：ファイルの配置、登録されるデータ、SPEC のサンプルコードから変えた点
- [Hono RAG API の処理とテスト例](./docs/rag-api.md)：`POST /rag` の処理順、応答の形式、認可の判定関数の差し替え方

## セットアップからデプロイまで

次のものを用意します。
Windows では WSL か Git Bash を使います。

- Node.js 22.18 以降と pnpm
- Cloudflare Workers Paid のアカウント
- Vercel AI Gateway の API キー
- Anthropic の API キー（回答の生成に Claude を使う場合）

### 1. 対象のファイルを置く

同梱の `rag.config.ts` は、SPEC の例と同じく `repositories/hono` を対象にしています。

```bash
git clone https://github.com/maronnjapan/base-rag-api.git
cd base-rag-api
git clone https://github.com/honojs/hono.git repositories/hono
```

別のディレクトリを対象にするときは、先に [rag.config.ts で決めること](#ragconfigts-で決めること) に沿って設定を書き換えます。

### 2. セットアップを実行する

```bash
./setup.sh
```

`setup.sh` は次の処理を順に行います。
再実行しても、作成済みの Vectorize Index と秘密値のファイルは変更しません。

1. 依存パッケージをインストールする。
2. Wrangler が未ログインなら `wrangler login` を実行する。
3. `rag.config.ts` から `wrangler.jsonc` を生成する。
4. まだ無い Vectorize Index を 1024 次元、cosine で作成する。
5. `.env` と `.dev.vars` の雛形を作成する。

### 3. 秘密値を設定する

`.env` は登録スクリプトが読みます。

| 変数 | 値 |
| --- | --- |
| `WORKERS_AI_ACCOUNT_ID` | Cloudflare のアカウント ID |
| `WORKERS_AI_API_TOKEN` | Workers AI の実行権限を持つ API トークン |

`.dev.vars` は `wrangler dev` で動かす Worker が読みます。

| 変数 | 値 |
| --- | --- |
| `AI_GATEWAY_API_KEY` | Vercel AI Gateway の API キー |
| `ANTHROPIC_API_KEY` | Anthropic の API キー。`llm.mode` が `cloudflare` なら空のままでよい |
| `RAG_API_KEY` | API の呼び出しに使うキー。`setup.sh` がランダムな値を入れている |

Vectorize の操作と Worker のデプロイには、`wrangler login` で認証したアカウントの権限を使います。

### 4. ファイルを登録する

```bash
pnpm run index
pnpm run upload
```

`pnpm run index` はファイルをチャンクに分けて Embedding し、Index ごとの NDJSON を `data/` に書き出します。
Hono を対象にした場合の出力は次のようになります（2026 年 12 月時点のリポジトリでの件数）。

```text
docs: 96 chunks
source: 2878 chunks
tests: 2289 chunks
```

`pnpm run upload` は NDJSON を Vectorize に登録します。
登録は非同期に反映されるため、件数を確認してから検索を試します。

```bash
pnpm exec wrangler vectorize info oss-docs
```

### 5. ローカルで動かす

```bash
pnpm exec wrangler dev
```

ローカルで動かす場合も、Workers AI と Vectorize は Cloudflare 上の実物に接続します。

```bash
curl -X POST http://localhost:8787/rag \
  -H "Authorization: Bearer <RAG_API_KEY の値>" \
  -H "Content-Type: application/json" \
  -d '{"query":"ミドルウェアの内部実装を教えて"}'
```

### 6. デプロイする

本番の Worker には Secret を登録してからデプロイします。

```bash
pnpm exec wrangler secret put AI_GATEWAY_API_KEY
pnpm exec wrangler secret put ANTHROPIC_API_KEY
pnpm exec wrangler secret put RAG_API_KEY
pnpm exec wrangler deploy
```

Worker がまだ無い状態で `secret put` を実行すると、Wrangler が Worker を作成するかを確認します。
ファイルの登録が済んでいれば、API の稼働中に手元のマシンを起動しておく必要はありません。

## rag.config.ts で決めること

| 項目 | 内容 |
| --- | --- |
| `name` | プロジェクト名。Worker は `<name>-rag`、Vectorize Index は `<name>-<Index 名>` になる |
| `root` | 収集元のディレクトリ。絶対パスか、このディレクトリからの相対パス |
| `include` | 収集するファイル。`root` からの glob で、ディレクトリ、個別のファイル、拡張子を指定する |
| `exclude` | 収集しないファイル。`root` からの glob |
| `indexes` | Index 名と、その Index を検索する必要があるかを Jev が判定するための問い |
| `classify` | ファイルの相対パスを受け取り、保存先の Index 名を返す関数。`undefined` を返したファイルは登録しない |
| `llm` | 回答生成モデル。`mode` が `auto` なら Jev の難易度判定で切り替え、`cloudflare` か `claude` なら固定する |

設定を変えたら `./setup.sh` を再実行します。
`wrangler.jsonc` が作り直され、追加した Index が作成されます。

ファイルの収集には次の規則があります。

- `.gitignore` は参照しない。ビルドの生成物を置くディレクトリは `exclude` に加える。
- 名前がドットで始まるファイルとディレクトリは `*` と `**` に一致しない。対象にするなら `.github/**/*.md` のように明示する。
- パターンの大文字と小文字は、Linux では区別し、macOS と Windows では区別しない。`README.MD` のような名前を Linux で対象にするなら `include` に加える。
- シンボリックリンクと、その先にあるファイルは読まない。
- `.md` と `.mdx` は見出しごと、JavaScript と TypeScript はトップレベルの宣言ごとに分割する。それ以外の拡張子は文字数だけで分割する。

## 別のプロジェクトに組み込む

このディレクトリをコピーし、`rag.config.ts` を書き換えれば、JavaScript 以外のプロジェクトでも使えます。
次の例は、対象のプロジェクトの `tools/rag/` にこのディレクトリを置いた場合の設定です。

```ts
import { defineConfig } from './app/scripts/config.ts'

export default defineConfig({
  name: 'shop',
  root: '../..',
  include: ['README.md', 'docs/**/*.md', 'api/**/*.py', 'web/src/**/*.{ts,tsx}'],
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

この設定では、Worker が `shop-rag`、Vectorize Index が `shop-guides`、`shop-api`、`shop-web` になります。
`classify` が `indexes` に無い名前を返すと、`pnpm run index` はエラーで止まります。
この例のように名前を直接書いていれば、`pnpm check` の型検査でも検出できます。

## 認可の判定方法を差し替える

API の実行を許可するかどうかは、`app/src/auth.ts` の `Authorize` 型の関数が判定します。
既定の `apiKey` は、`Authorization` ヘッダーが `Bearer <RAG_API_KEY>` と一致するリクエストを許可します。

```ts
// app/src/worker.ts
export default createApp(apiKey)
```

`apiKey` を別の関数に置き換えると、判定方法が変わります。
関数はリクエスト全体と Worker のバインディングを受け取るので、DPoP のような送信者制約付きトークンの検証も、この関数の中に書けます。
関数の書き方は [認可の判定関数を差し替える](./docs/rag-api.md#認可の判定関数を差し替える) にあります。

## 登録し直すときの注意

`pnpm run index` と `pnpm run upload` を再実行すると、内容が同じチャンクは同じ ID で上書きされます。
一方で、ファイルの変更や削除によって不要になったチャンクは Vectorize に残ります（SPEC §49 の未実装項目）。
古いチャンクを残したくないときは、Index を作り直してから登録します。
作り直してから登録が反映されるまでの間、API はその Index を検索できません。

```bash
pnpm exec wrangler vectorize delete oss-docs
pnpm exec wrangler vectorize delete oss-source
pnpm exec wrangler vectorize delete oss-tests
./setup.sh
pnpm run index
pnpm run upload
```

## 外部のサービスに送られるデータ

登録時には、チャンクの本文を Workers AI に送り、Vectorize に保存します。
検索時には、検索で選ばれた本文を充足度の判定のために Jev へ送り、回答の生成に Claude が選ばれた場合は Anthropic へも送ります。
機密のファイルを対象にするときは、各サービスのデータの利用条件と保持条件を確認してください。

## 開発時の確認

```bash
pnpm check
pnpm test
```

テストは Cloudflare、Jev、Anthropic への通信を模擬するので、認証情報なしで実行できます。
