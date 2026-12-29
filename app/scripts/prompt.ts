import { createInterface } from 'node:readline/promises'

/** 端末から実行されていて、利用者に質問できるか。 */
export const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY)

/** 質問を表示し、入力された 1 行を返す。何も入力されなければ fallback を返す。Ctrl+C と Ctrl+D では終了する。 */
export async function ask(question: string, fallback = '') {
  const lines = createInterface({ input: process.stdin, output: process.stdout })
  lines.once('SIGINT', () => process.exit(130))
  const stop = () => process.exit(130)
  lines.once('close', stop)
  const answer = await lines.question(fallback ? `${question} [${fallback}]: ` : `${question}: `)
  lines.off('close', stop)
  lines.close()
  return answer.trim() || fallback
}

/** はい・いいえで答える質問。 */
export async function confirm(question: string, fallback: 'y' | 'n' = 'y') {
  return /^y(es)?$/i.test(await ask(`${question} (y/n)`, fallback))
}

/** 入力された文字を画面に出さずに 1 行を読む。API キーの入力に使う。 */
export function askHidden(question: string) {
  const { stdin, stdout } = process
  stdout.write(`${question}（入力した文字は表示されません）: `)
  return new Promise<string>(resolve => {
    let value = ''
    const finish = () => {
      stdin.off('data', read).setRawMode(false).pause()
      stdout.write('\n')
    }
    const read = (chunk: Buffer) => {
      for (const char of chunk.toString('utf8')) {
        if (char === '\r' || char === '\n') {
          finish()
          return resolve(value.trim())
        }
        if (char === '\x03' || char === '\x04') {
          finish()
          process.exit(130)
        }
        if (char === '\x7f' || char === '\b') value = value.slice(0, -1)
        else if (char >= ' ') value += char
      }
    }
    stdin.setRawMode(true).resume().on('data', read)
  })
}
