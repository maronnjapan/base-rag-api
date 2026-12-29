import { spawn, spawnSync } from 'node:child_process'

/** 擬似端末を作る、util-linux の script コマンドがあるかどうかです。macOS の script は引数の形が違うので使いません。 */
export const hasTerminal = /util-linux/.test(spawnSync('script', ['--version'], { encoding: 'utf8' }).stdout ?? '')

const quote = text => `'${text.replaceAll("'", "'\\''")}'`

/**
 * コマンドを、端末から実行したときと同じ状態で動かします。
 *
 * answers は [画面に出るのを待つ正規表現, 答え] の並びです。順に、画面に正規表現の文字列が出るのを待ってから、答えを入力します。
 * 答えの代わりに関数を渡すと、その関数を呼びます。関数が文字列を返したときは、それを入力します。
 * 質問が出ないまま止まったときは、timeoutMs がたつとコマンドを終わらせ、それまでの画面を返します。
 *
 * @param {string[]} command
 * @param {{ cwd: string, env: Record<string, string | undefined>, answers: [RegExp, string | (() => string | void)][], timeoutMs?: number }} options
 * @returns {Promise<{ status: number | null, output: string, unanswered: string[] }>}
 */
export function runInTerminal(command, options) {
  return new Promise(resolve => {
    const child = spawn('script', ['-qefc', command.map(quote).join(' '), '/dev/null'], { cwd: options.cwd, env: { ...options.env, TERM: 'xterm' } })
    const answers = [...options.answers]
    let output = '', read = 0
    const timer = setTimeout(() => child.kill('SIGKILL'), options.timeoutMs ?? 120_000)
    child.stdout.setEncoding('utf8').on('data', chunk => {
      output += chunk
      if (!answers[0]?.[0].test(output.slice(read))) return
      read = output.length
      const [, next] = answers.shift(), answer = typeof next === 'function' ? next() : next
      if (answer === undefined) return
      // 質問を表示してから入力を受け付けるまでに間があるので、少し待ってから送ります。
      setTimeout(() => child.stdin.write(`${answer}\r`), 100)
    })
    child.on('close', status => {
      clearTimeout(timer)
      resolve({ status, output: output.replaceAll('\r\n', '\n').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''), unanswered: answers.map(([pattern]) => String(pattern)) })
    })
  })
}
