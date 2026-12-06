# base-rag-api

Git リポジトリを検索し、回答と根拠ファイルを返す Hono 製の RAG API です。手元でコードと文書をチャンクに分け、Cloudflare Vectorize に登録します。デプロイ後の検索と回答生成は Cloudflare Workers 上で動きます。

## 実装を読む

- ローカル CLI が Git の本文を分割し、Vectorize に登録して Worker へ引き渡す流れを、自分のクローンで試せます。[全体構成とデータ登録](./docs/architecture.md)
- 1 件の `POST /rag` を、認証、検索先判定、再ランキング、追加検索、モデル選択、出典付き回答までテストデータで追えます。[Hono RAG API の実装ガイド](./docs/rag-api.md)

## クローンからデプロイまで

Git、Bash、Node.js 22.18 以降（npm 同梱）が必要です。Cloudflare Workers Paid アカウントと、索引を作りたいプロジェクトのローカルクローンを用意してください。

```sh
git clone https://github.com/maronnjapan/base-rag-api.git
cd base-rag-api
./setup.sh
```

1. **対象リポジトリと Worker 名**を入力します。リポジトリには対象プロジェクトのパスを指定します。Worker 名はプロジェクトごとに選んでください。物理インデックス名は `<Worker 名>-<インデックス名>` です。
2. **インデックス名**をカンマ区切りで入力します。Enter で `source,tests,docs` を採用します。各インデックスについて資料の種類、対象パス、除外パス、Jev が検索先を選ぶときの説明を入力します。
3. **回答モデルと認証情報**を入力します。以下の環境変数も利用できます。秘密値の入力は画面に表示されません。
4. スクリプトは依存パッケージを導入し、対象コミットとチャンク数を表示します。必要なインデックスを作成し、Embedding と登録を実行します。反映を確認した後、Wrangler が Worker と Secrets を一緒にデプロイし、URL を表示します。

| 値 | 用途 |
| --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | 配置先アカウントの 32 桁の ID |
| `CLOUDFLARE_API_TOKEN` | 同じアカウントでの Workers AI 推論、Vectorize の作成・読み書き、Worker と Secrets のデプロイに使うトークン |
| `AI_GATEWAY_API_KEY` | Vercel AI Gateway 経由で TypeSafe AI Jev による検索先と根拠の判定を実行 |
| `ANTHROPIC_API_KEY` | 回答モード `auto` または `claude` で使用。`cloudflare` では入力を省略 |
| `RAG_API_KEY` | `POST /rag` 用の Bearer キー。空欄なら初回に生成し、次回から同じキーを使用 |

API キーは `.rag/<アカウント ID>/<Worker 名>/api-key` に所有者のみ読み書きできる権限で保存します。デプロイ用の一時ファイルは終了時に削除します。Vercel や Anthropic のキーをプロジェクト設定や Wrangler の公開変数に書く必要はありません。

## インデックスと分割方法

| 資料の種類 | 対象拡張子 | 既定の選び方と分割単位 |
| --- | --- | --- |
| `source` | `.ts`、`.tsx`、`.mts`、`.cts`、`.js`、`.jsx`、`.mjs`、`.cjs` | テストに該当するパスを除く。TypeScript Compiler API で関数・型・変数などのトップレベル宣言に分割。大きなクラスはメンバー単位 |
| `tests` | `source` と同じ | `test/`、`tests/`、`spec/`、`specs/`、`__tests__/`、`__snapshots__/` の配下と `*.test.*`、`*.spec.*`。テストにもコードと同じ AST 分割を適用 |
| `docs` | `.md`、`.mdx` | リポジトリ全体の文書。remark の Markdown・GFM・MDX AST で見出しごとに分割。コードフェンス内の `#` は本文として保持 |

対象・除外パスには、Git ルートに対する相対ディレクトリ、ファイル名、glob を指定します。`.` はルート全体、`**` は複数階層に一致します。対話入力で複数指定する場合は `;` で区切ります。たとえば `packages/api/src;packages/shared/types.ts` です。テスト用パスを `qa` に変えると `qa/login.ts` のような名前でも登録できます。独立したインデックスの範囲は重ねることもでき、検索時には同じチャンクの候補をまとめます。

入力はセットアップ開始時の Git `HEAD` にある通常ファイルです。未コミットの編集、シンボリックリンク、サブモジュール、ビルド成果物などは対象から外れます。Go などの言語は専用パーサーの追加が必要です。

長いセクションは 1,800 文字、オーバーラップ 200 文字を基準に追加分割します。登録前に本文を含む metadata の 10 KiB 制限を確認します。BGE-M3 で最大 16 件ずつ埋め込み、1,024 次元・cosine の Vectorize インデックスへ NDJSON をバッチ登録します。

## 別のプロジェクトへの組み込み

対話入力は `rag.config.json` に保存されます。再実行時には前回の設定が初期値になります。対象プロジェクトに JSON を置き、クローンしたテンプレートから読み込むこともできます。`repository` は **その JSON のあるディレクトリ**を基準に解決します。

```json
{
  "repository": ".",
  "worker": "shop-rag",
  "mode": "cloudflare",
  "indexes": [
    { "name": "checkout", "kind": "source", "paths": ["packages/checkout/src"] },
    { "name": "acceptance", "kind": "tests", "paths": ["qa", "packages/checkout/**/*.spec.ts"] },
    { "name": "guides", "kind": "docs", "paths": ["README.md", "docs"], "exclude": ["docs/archive"], "description": "導入手順と購入者向けガイド" }
  ]
}
```

```sh
./setup.sh --plan --config ../shop/rag.config.json
./setup.sh --config ../shop/rag.config.json
```

`--plan` は実データを分割して件数を表示し、ローカルに `wrangler.jsonc` を生成します。Cloudflare への書き込みや推論料金は発生しません。`--config` と必要な環境変数を渡せば、端末のない環境でもデプロイできます。`cloudflareModel` と `claudeModel` で回答モデルの ID を変更できます。

コードや設定を更新したら、同じセットアップを再実行します。チャンク集合ごとに Vectorize の namespace を決め、Worker は反映済みの集合だけを検索します。途中で失敗したときは同じコマンドで再試行できます。同じ入力の再実行でも Embedding を行います。古い namespace のベクトルは保存容量を使い続けます。

## API を呼び出す

Wrangler が表示した URL に `/rag` を付けてください。`KEY_FILE` にはセットアップが表示したパスを指定します。

```sh
RAG_URL='https://shop-rag.<your-subdomain>.workers.dev/rag'
KEY_FILE='.rag/<account-id>/shop-rag/api-key'
curl -sS "$RAG_URL" \
  -H "Authorization: Bearer $(cat "$KEY_FILE")" \
  --json '{"query":"チェックアウトで入力エラーになる条件と、そのテストを教えて"}'
```

`query` は空白だけの値を除く 1〜4,000 文字です。回答の `[1]` は `sources` の `ref: 1` と対応し、`path` と `commit` から原文を確認できます。各参照の `kind` は資料の種類、`index` は登録先のインデックス名です。`indexes` には実際に検索したインデックスが入ります。根拠が揃うと `provider`、`model`、`complexity` も返します。

質問の Embedding は 1 回です。Jev が選んだインデックスを並列検索し、Workers AI で再ランキングします。根拠が足りない場合は未検索のインデックスを一度だけ追加検索します。それでも足りなければ、資料不足を返します。`auto` では難易度が高い質問を Claude に、それ以外を Workers AI に振り分けます。`claude` と `cloudflare` は回答生成先を固定します。

チャンク本文は登録時に Workers AI と Vectorize へ送られます。検索で選ばれた本文は判定時に Jev へ、Claude を選んだ場合は回答生成時に Anthropic へ送られます。

## 開発時の検証

```sh
pnpm check
pnpm test
pnpm exec wrangler deploy --dry-run --config wrangler.jsonc
```

生成済みの設定とローカル用の `.dev.vars`（`RAG_API_KEY`、`AI_GATEWAY_API_KEY`、必要に応じて `ANTHROPIC_API_KEY`）を使えば、`pnpm dev` で起動できます。開発時も AI と Vectorize は設定した Cloudflare アカウントに接続します。設計の背景と将来の拡張項目は [SPEC.md](./SPEC.md) を参照してください。
