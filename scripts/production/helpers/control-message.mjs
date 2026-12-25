// 運用の指示（管理用の Queue に送るメッセージ）を組み立てて、確かめます。
//
// 確かめるときは、state Worker が届いたメッセージを確かめるのと同じ関数（workers/state/src/control.ts）を使います。
// そのため、ここで通ったメッセージは、state Worker でも形の誤りとして捨てられません。
//
// 使い方: node control-message.mjs <リポジトリの直下> < 指示の JSON
//   標準出力: Queue に送る本文（{"body": 指示, "content_type": "json"}）
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** state Worker が返す誤りの名前と、運用担当者に見せる説明です。 */
const PROBLEMS = {
  invalid_json: '指示を JSON として読めません。',
  not_an_object: '指示が JSON のオブジェクトではありません。',
  unknown_command: '指示の名前が違います。stop、resume、resolve-unknown、resend-audit のどれかを指定してください。',
  unexpected_field: 'この指示では使えないオプションが指定されています。',
  invalid_operator: '運用担当者の名前（--operator）は、1 文字以上、256 文字以下で指定してください。',
  invalid_ledgers: '台帳（--ledgers）は、all か、A、B、C、D をコンマで区切って指定してください。',
  invalid_ledger: '台帳（--ledger）は、A、B、C、D のどれかを指定してください。',
  invalid_scope: '止める対象（--scope）は、intake か、model:<モデルの名前> を指定してください。',
  invalid_reason: '理由（--reason）は、1 文字以上、256 文字以下で指定してください。',
  invalid_operation_id: '予約の ID（--operation）を指定してください。',
  invalid_amount: '金額（--amount-microusd）は、0 以上の整数（マイクロ USD）で指定してください。',
}

/** 指示を確かめて、Queue に送る本文を返します。誤りがあれば、説明を付けた Error を投げます。 */
export async function controlRequestOf(root, candidate) {
  const { parseControlMessage } = await import(pathToFileURL(join(root, 'workers/state/src/control.ts')).href)
  const parsed = parseControlMessage(candidate)
  if (!parsed.ok) throw new Error(PROBLEMS[parsed.problem] ?? `指示の形が正しくありません（${parsed.problem}）。`)
  // 省いた項目（undefined）は、JSON にすると消えます。
  return { body: JSON.parse(JSON.stringify(parsed.message)), content_type: 'json' }
}

if (import.meta.main) {
  try {
    const root = process.argv[2]
    if (!root) throw new Error('使い方: node control-message.mjs <リポジトリの直下> < 指示の JSON')
    console.log(JSON.stringify(await controlRequestOf(root, JSON.parse(readFileSync(0, 'utf8')))))
  } catch (error) {
    console.error(`エラー: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}
