# Hono RAG API の処理とテスト例

`POST /rag` は質問を受け取り、回答と、回答用の LLM に渡した資料の一覧を返す。
処理の順序と閾値は [SPEC.md](../SPEC.md) の §18 から §27 のとおりである。
検索するデータの作り方は [全体構成とデータ登録](./architecture.md) にある。

## リクエストの受け付け

```http
POST /rag HTTP/1.1
Authorization: Bearer <RAG_API_KEY>
Content-Type: application/json

{"query":"ミドルウェアの内部実装について教えて"}
```

`app/src/worker.ts` は次の順にリクエストを処理する。

1. `POST /rag` 以外のリクエストに 404 を返す。
2. 認可の判定関数を呼ぶ。関数が拒否の応答を返したら、それをそのまま返す。
3. 本文を検証する。`query` が文字列で、空白以外の文字を含み、4000 文字以下でなければ 400 を返す。
4. `rag()` を呼び、結果を JSON で返す。

認可の判定は本文の検証と推論より前にあるので、拒否したリクエストは Workers AI や Jev を呼ばない。

## 認可の判定関数を差し替える

API の実行を許可するかどうかは、`app/src/auth.ts` の `Authorize` 型の関数が決める。

```ts
export type Authorize = (request: Request, env: Env) => Promise<true | Response>
```

関数は、許可するなら `true` を返し、拒否するならクライアントへ返す `Response` を返す。
`true` を返し忘れた分岐は型検査でエラーになり、実行しても許可にはならない。
`request` からはメソッド、URL、すべてのヘッダーを読める。
`env` からは Worker の Secret とバインディングを読める。

既定の `apiKey` は、`Authorization` ヘッダーの全体を `Bearer <RAG_API_KEY>` とタイミングセーフに比較する。
`RAG_API_KEY` が未設定の Worker は、すべてのリクエストを拒否する。

判定方法は `app/src/worker.ts` の最後の行で選ぶ。

```ts
export default createApp(apiKey)
```

DPoP のような送信者制約付きトークンだけを受け付けるには、その検証を行う関数を書き、`apiKey` と置き換える。
次のコードは関数の形を示す例であり、`verify` の中身（アクセストークンの検証と、DPoP proof の署名、`htm`、`htu`、`jti`、`ath` の検証）はこのリポジトリに含まれていない。

```ts
// app/src/dpop.ts
import type { Authorize } from './auth.ts'

export const dpop: Authorize = async (request, env) => {
  const token = request.headers.get('Authorization')?.match(/^DPoP (.+)$/)?.[1]
  const proof = request.headers.get('DPoP')
  if (token && proof && await verify(token, proof, request.method, request.url, env)) return true
  return new Response('Unauthorized', { status: 401, headers: { 'WWW-Authenticate': 'DPoP algs="ES256"' } })
}
```

```ts
// app/src/worker.ts
export default createApp(dpop)
```

検証に使う Secret やバインディングを増やすときは、`app/src/config.ts` の `Env` に型を足す。
KV のようなバインディングは、`app/scripts/config.ts` の `wranglerConfig` にも足す。

## 質問から回答までの処理順

```mermaid
sequenceDiagram
    participant C as 利用者
    participant W as Worker
    participant J as Jev
    participant A as Workers AI
    participant V as Vectorize
    participant L as 回答用 LLM
    C->>W: POST /rag
    W->>J: 検索先の判定
    W->>A: 質問の Embedding
    W->>V: 選んだ Index を並列に検索
    W->>A: Rerank
    W->>J: 充足度と難易度の判定
    opt 資料が不足し、未検索の Index がある
        W->>V: 残りの Index を同じベクトルで検索
        W->>A: Rerank
        W->>J: 充足度と難易度の判定
    end
    alt 資料が十分
        W->>L: 質問と資料
        W-->>C: 回答と資料の一覧
    else 資料が不足
        W-->>C: 資料不足の応答
    end
```

`app/src/rag.ts` の `rag()` が、この順に各ファイルの関数を呼ぶ。

1. **検索先の判定**（`router.ts`）：Index ごとの問いを Jev に Boolean で判定させ、確率が 0.40 以上の Index をすべて選ぶ。該当が無いときと、判定の呼び出しが失敗したときは、すべての Index を選ぶ。
2. **質問の Embedding**（`search.ts`）：質問を `@cf/baai/bge-m3` でベクトルにする。追加検索でも同じベクトルを使うので、呼び出しは 1 回である。
3. **検索**（`search.ts`）：選んだ Index を並列に検索し、Index ごとに上位 8 件を取る。
4. **Rerank**（`rerank.ts`）：ID が同じ候補を 1 件にまとめ、`@cf/baai/bge-reranker-base` で上位 6 件に絞る。
5. **充足度と難易度の判定**（`assess.ts`）：資料だけで質問に答えられる確率と、回答に必要な推論の難易度を、1 回の呼び出しで Jev に判定させる。確率が 0.70 以上なら回答の生成に進む。
6. **追加検索**（`rag.ts`）：資料が不足していて未検索の Index が残っていれば、残りを検索して候補に加え、4 と 5 をやり直す。追加検索は 1 回までである。
7. **回答の生成**（`llm.ts`）：次の表で選んだ LLM に、質問と参照番号付きの資料を JSON で渡す。

| `LLM_MODE` | 難易度が `low`、`medium` | 難易度が `high` |
| --- | --- | --- |
| `auto` | Workers AI | Claude |
| `cloudflare` | Workers AI | Workers AI |
| `claude` | Claude | Claude |

`LLM_MODE` を固定しても、検索先と充足度の判定には Jev を使う。
1 回の質問で呼び出す回数は、Jev が最大 3 回、Rerank が最大 2 回、回答の生成が最大 1 回になる。

検索件数と閾値は `app/src/config.ts` の `CONFIG` にある。

## 応答の形式

資料が十分なときの応答は次の形になる。

```json
{
  "answer": "Call routes.add [1].",
  "provider": "cloudflare",
  "complexity": "medium",
  "indexes": ["docs", "source"],
  "sources": [
    { "ref": 1, "path": "routes.ts", "commit": "abc", "kind": "source" },
    { "ref": 2, "path": "guide.md", "commit": "abc", "kind": "docs" }
  ]
}
```

| フィールド | 内容 |
| --- | --- |
| `answer` | 回答。`[1]` のような番号は `sources` の `ref` に対応する |
| `provider` | 回答を生成したサービス。`cloudflare` か `claude` |
| `complexity` | Jev が判定した難易度。`low`、`medium`、`high` のいずれか |
| `indexes` | 検索した Index 名 |
| `sources` | 回答用の LLM に渡した資料。`kind` は Index 名で、`commit` は登録時に記録されていた場合だけ入る |

`sources` は LLM に渡した資料の一覧であり、そのすべてが回答の根拠に使われたとは限らない。

追加検索のあとも資料が不足しているときは、回答を生成せずに次の形を HTTP 200 で返す。
この応答に `provider` と `complexity` は入らない。

```json
{
  "answer": "回答に必要な資料が不足しています。",
  "indexes": ["docs", "source"],
  "sources": [
    { "ref": 1, "path": "routes.ts", "commit": "abc", "kind": "source" },
    { "ref": 2, "path": "guide.md", "commit": "abc", "kind": "docs" }
  ]
}
```

## 失敗時の応答

| HTTP | 条件 | 本文 |
| --- | --- | --- |
| 401 | 認可の判定関数が拒否した。既定の `apiKey` では、キーが未設定、ヘッダーが無い、値が一致しない場合 | `Unauthorized`。`WWW-Authenticate: Bearer` ヘッダーが付く |
| 400 | 本文が JSON でない。または `query` が文字列でない、空白だけ、4000 文字を超える | `{"error":"Invalid query"}` |
| 404 | `POST /rag` 以外のリクエスト | Hono の既定の応答 |
| 500 | Embedding、検索、Rerank、充足度の判定、回答の生成のいずれかが失敗した | `{"error":"RAG request failed"}` |

500 の応答に原因は含めず、エラーの内容は Worker のログに出力する。

検索先の判定だけは、失敗してもすべての Index を検索して処理を続ける。
ただし、AI SDK が失敗した呼び出しを再試行するので、切り替えまでに時間がかかる。
Jev が 503 を返し続ける状況をローカルの workerd で模擬したところ、3 回の呼び出しのあとに切り替わり、応答までに約 6 秒かかった。

## テストで処理を追う

`app/test/worker.test.ts` は、Workers AI と Vectorize のバインディング、Jev と Anthropic への通信を模擬し、Hono にリクエストを渡して応答を確かめる。
追加検索が起きる場合の処理は、次のテストで追える。

```bash
node --test --test-name-pattern='追加検索' app/test/worker.test.ts
```

このテストでは、`docs` に `guide.md`、`source` に `guide.md` と `routes.ts` のチャンクが入っている。

| 段階 | テストで使う値と結果 |
| --- | --- |
| 検索先の判定 | `docs` が 0.7、`source` が 0.1 なので、`docs` だけを検索する |
| 1 回目の充足度 | 0.6 なので不足と判定し、未検索の `source` を追加で検索する |
| Rerank | 両方の Index から返った `guide.md` を 1 件にまとめる。模擬の Reranker は渡された順の逆を返すので、順位は `routes.ts`、`guide.md` になる |
| 2 回目の充足度 | 0.85 で十分、難易度は `medium` なので、Workers AI で回答を生成する |
| 応答 | 前節の 1 つ目の JSON と同じ内容になる |

同じファイルに、認可の判定関数の差し替え、検索先の判定の失敗、`LLM_MODE` ごとの LLM の選択、エラー時の応答のテストがある。
