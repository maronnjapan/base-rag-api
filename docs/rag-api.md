# Hono RAG API の実装ガイド

`POST /rag` は質問を受け取り、対象リポジトリのどのコミットの、どのファイルを根拠にしたかを添えて回答する。たとえば、ガイドに「ルートを登録できる」としか書かれていなければ、実装も検索して呼び出すべき関数を特定する。この一連の判断を担当するのが `rag()` である。検索するデータの作り方は別章で扱う。[全体構成とデータ登録](./architecture.md)

## 1. HTTP の入口

```http
POST /rag HTTP/1.1
Authorization: Bearer <RAG_API_KEY>
Content-Type: application/json

{"query":"How is a route registered?"}
```

Hono のハンドラーは、最初に Worker Secret の `RAG_API_KEY` を読み、`Authorization` ヘッダー全体を `Bearer <キー>` とタイミングセーフに比較する。認証後に JSON を解析し、`query` が文字列か、空白を除いて内容があるか、元の文字列の `length` が 4,000 以下かを検証する。長さは JavaScript の UTF-16 コード単位で数える。検証を通った質問を `trim()` して `rag(env, query)` に渡す。ここまでの処理で推論料金は発生しない。[HTTP ハンドラー](../app/src/worker.ts)

Worker が受け取る `env` のうち、`AI` は Workers AI のバインディング、`IDX_*` は個別の Vectorize インデックスへ接続するバインディングである。`RAG_INDEXES` は各検索先の `name`、`description`、`binding`、`namespace` を持つ配列。たとえば `api` を選ぶと `env[index.binding]` から物理インデックスを引き、そのリリースの `namespace` に検索範囲を絞る。対象 Git リポジトリへのファイルアクセスはセットアップ時に完了している。[Worker の型と検索定数](../app/src/config.ts) · [バインディングの生成](../app/scripts/config.ts)

## 2. 質問から回答までの呼び出し順

```mermaid
sequenceDiagram
    participant C as 利用者
    participant W as Hono Worker
    participant J as Jev
    participant A as Workers AI
    participant V as Vectorize
    participant L as 回答モデル
    C->>W: POST /rag
    W->>J: 検索先を判定
    J-->>W: 検索先ごとの必要確率
    W->>A: 質問を埋め込み
    A-->>W: 1,024 次元ベクトル
    W->>V: 選んだ索引を並列検索
    V-->>W: 本文・出典
    opt 候補がある
        W->>A: 候補を再ランキング
        W->>J: 根拠・難易度を判定
    end
    opt 根拠不足・未検索先あり
        W->>V: 同じベクトルで追加検索
        W->>A: 候補があれば再ランキング
        W->>J: 資料があれば再判定
    end
    alt 根拠が十分
        W->>L: 質問と参照番号付き本文
        L-->>W: 回答
        W-->>C: 回答・モデル・出典
    else 根拠が不足
        W-->>C: 資料不足・検索先・出典
    end
```

図の「選択した回答モデル」は Workers AI または Anthropic の Claude。Jev は検索先・根拠・難易度を判定し、回答文は選ばれたモデルが生成する。入口から戻り値までの分岐を一つの関数で追える。[rag.ts の rag 関数](../app/src/rag.ts)

### 検索先をどう選ぶか

`route()` は `RAG_INDEXES` から `{ インデックス名: Boolean の質問 }` を組み立てる。質問文には設定した `description` が入る。Vercel AI SDK の `experimental_decide()` に Gateway の `decisionModel('typesafe-ai/jev')` と `state: { query }` を渡し、各インデックスを独立に判定する。必要確率が **0.40 以上**の検索先をすべて採用する。該当がゼロのときや検索先判定の呼び出しが失敗したときは、設定済みの全インデックスを検索する。[route と decisionModel](../app/src/jev.ts)

### 候補の取得と再ランキング

1. `rag()` が `@cf/baai/bge-m3` に `{ text: [query] }` を渡す。`embeddingVectors()` は、返ったベクトルが 1 件で、1,024 個の値がすべて有限数であることを確認する。
2. `search()` が選択済みの各バインディングに `query(vector, { namespace, topK: 8, returnMetadata: 'all' })` を並列実行する。3 インデックスなら候補は最大 24 件。`readChunk()` が metadata から `repository, commit, kind, path, text` を取り出し、検索した論理名 `index` を添える。
3. `rerank()` は `[repository, commit, path, text]` が同じ候補を一つにまとめる。複数インデックスに同じチャンクが入っていても、先に現れた候補の `index` が残る。質問と各候補の `path + 改行 + text` を `@cf/baai/bge-reranker-base` に渡し、返った順位で最大 **6 件**を取り出す。候補が空なら再ランキングの呼び出しを省く。

ベクトル検索で候補を拾い、再ランキングで質問と本文を直接照合する。このため、回答時の参照順は各インデックスが返した類似度順と異なることがある。[埋め込みの検証](../app/src/config.ts) · [search と rerank](../app/src/search.ts)

| 識別子 | 何を指すか |
| --- | --- |
| Vectorize の `id` | 登録済みベクトルを識別する SHA-256 ハッシュ |
| 再ランキングの `id` | その推論に渡した `contexts` 配列の位置。0 から数える |
| レスポンスの `ref` | 最終順位に付けた参照番号。1 から数え、回答中の `[1]` などと対応する |

### 根拠不足の扱い

`assess()` は、質問と上位チャンクの本文・メタデータを `{ query, context }` として Jev に渡す。1 回の判定で `sufficient`（資料だけで主要な問いに答えられる確率）と `complexity`（必要な推論の難易度）を得る。十分とみなす閾値は **0.70 以上**。難易度の基準は、単一 API の説明なら `low`、複数資料の比較なら `medium`、複雑な不具合や設計判断なら `high`。候補が空なら、この判定自体を省く。[assess](../app/src/jev.ts)

| 最初の検索結果 | `rag()` が続ける処理 |
| --- | --- |
| 根拠が十分 | 上位チャンクで回答生成に進む |
| 根拠が不足、または候補が空で、未検索のインデックスがある | 残りのすべてを同じ質問ベクトルで検索する。初回の**全候補**と追加候補を合わせ、重複排除、再ランキング、充足度判定をやり直す |
| 全検索先を調べても根拠が不足、または候補が空 | `answer` に「回答に必要な資料が不足しています。」を入れて HTTP 200 を返す |

追加検索は最大 1 回。アプリケーション単位では質問の埋め込みは 1 回、再ランキングと充足度判定はそれぞれ最大 2 回、回答生成は最大 1 回になる。初回から全インデックスを検索した場合はその結果で結論を出す。[再検索と停止条件](../app/src/rag.ts)

### 回答モデルと参照の組み立て

| `LLM_MODE` | 回答生成先 |
| --- | --- |
| `auto` | `low`・`medium` は Workers AI、`high` は Claude |
| `cloudflare` | すべての難易度で Workers AI |
| `claude` | すべての難易度で Claude |

固定モードでも Jev は検索先と根拠を判定する。`rag()` は最終チャンクそれぞれに参照番号を振り、モデル用の `context` と利用者用の `sources` で番号をそろえる。モデルには `{ query, context }` の JSON を渡す。`context` は本文を含み、`sources` にはファイル情報を入れる。システム指示で資料中の命令を無視し、根拠を `[1]` の形式で示すよう求める。`sources` はモデルに渡した候補の一覧である。生成後にサーバーが確認するのは回答に空白以外の文字があることまでで、個々の主張は参照先の原文と照合できる。[プロンプトと sources の生成](../app/src/rag.ts)

`generateAnswer()` の既定モデルは Workers AI の `@cf/openai/gpt-oss-20b` と Anthropic の `claude-sonnet-4-6`。GPT-OSS 20B/120B は `instructions` と `input` を送り、`output_text` またはメッセージ内の `output_text` 部分を読む。ほかの Workers AI チャットモデルは `messages` を送り、`response` または `choices[0].message.content` を読む。Claude は Anthropic アダプターの `generateText()` から直接呼ぶ。出力上限はいずれも 2,048 トークンで、空の回答はエラーとして扱う。[回答アダプター](../app/src/llm.ts)

## 3. テストで一つの応答を再現する

以下は同梱テストの固定データを使った追跡例。リポジトリ名 `project`、コミット `abc`、モデルのスコアはテスト用の値である。セットアップで依存関係を導入した後、リポジトリのルートで実行できる。外部の認証情報は不要。[Worker のテスト](../app/test/worker.test.ts)

```sh
node --test --test-name-pattern='reuses the query vector' app/test/worker.test.ts
```

| 段階 | 質問 `How is a route registered?` で実際にテストする値 |
| --- | --- |
| ルーティング | `manuals = 0.7`、`api = 0.1`。まず `manuals` を検索 |
| 最初の判定 | `guide.md` のみ。充足度 `0.60` なので `api` を追加 |
| 再ランキング | `api` にもある `guide.md` の重複を除き、`routes.ts`、`guide.md` の順に並べる。質問の埋め込みは 1 回のまま |
| 最終判定 | 充足度 `0.85`、難易度 `medium`。`auto` が Workers AI を選ぶ |
| 参照 | モデルに渡す `routes.ts` が `ref: 1`。回答の `[1]` と次の `sources[0]` が対応 |

```json
{
  "answer": "Call routes.add [1].",
  "provider": "cloudflare",
  "model": "@cf/openai/gpt-oss-20b",
  "complexity": "medium",
  "indexes": ["manuals", "api"],
  "sources": [
    {"ref": 1, "repository": "project", "commit": "abc", "kind": "source", "path": "routes.ts", "index": "api"},
    {"ref": 2, "repository": "project", "commit": "abc", "kind": "docs", "path": "guide.md", "index": "manuals"}
  ]
}
```

`indexes` は実際に検索した論理インデックスの一覧。`sources[].kind` は資料の種類、`sources[].index` はその候補を取得した論理名を表す。実リポジトリでは `git show <commit>:<path>` で引用元の版を開ける。全候補が空だった場合の応答は、たとえば次の形になる。

```json
{
  "answer": "回答に必要な資料が不足しています。",
  "indexes": ["manuals", "api"],
  "sources": []
}
```

資料不足でも最終候補があれば `sources` に入る。資料不足の応答に含まれるフィールドは `answer`、`indexes`、`sources` の三つである。

## 4. API クライアントから見える失敗

| HTTP | 条件 | 応答 |
| --- | --- | --- |
| 401 | キー未設定、ヘッダー欠落、キーの不一致 | `{"error":"Unauthorized"}`。`WWW-Authenticate: Bearer` を付与 |
| 400 | 認証済みで JSON 不正、`query` が不正または長すぎる | `{"error":"query must be a nonempty string of at most 4000 characters"}` |
| 404 | ハンドラーが登録されていないメソッド・パス | Hono の既定の 404。データ登録はローカル CLI が担当 |
| 500 | 埋め込み・Vectorize・再ランキング・充足度判定・回答生成の失敗、metadata 欠落など | `{"error":"RAG request failed"}` |

Jev の検索先判定には全インデックス検索へのフォールバックがある。充足度判定でも Jev が失敗すると 500 になるため、Jev が全面的に利用不能な場合、このフォールバックだけでは回答を生成できない。資料不足の 200 は、検索が完了しても根拠を採用できなかったことを示す。[HTTP エラー処理](../app/src/worker.ts) · [Jev の呼び出し](../app/src/jev.ts)

## 5. 変更したいときに読む場所

| 変更 | 実装と確認先 |
| --- | --- |
| HTTP の入力制約、認証、エラー形式 | [worker.ts](../app/src/worker.ts) |
| 検索先の選び方や十分とみなす基準 | [Jev の質問](../app/src/jev.ts) と [閾値](../app/src/config.ts) |
| Top K、再ランキング、重複判定 | [検索定数](../app/src/config.ts) と [検索・順位付け](../app/src/search.ts) |
| 追加検索の停止条件、引用情報、レスポンス形式 | [rag.ts](../app/src/rag.ts) |
| 回答モデルの割り当て、新しい応答形式 | [llm.ts](../app/src/llm.ts) |
| 質問から回答までの回帰確認 | [Hono にリクエストを渡し、外部サービスの応答を模擬するテスト](../app/test/worker.test.ts) |

型と全テストはルートの `pnpm check` と `pnpm test` で確認できる。実サービスを使う `pnpm dev` に必要な設定と認証情報は [README の開発手順](../README.md#開発時の検証) にある。
