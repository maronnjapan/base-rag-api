import { spawn, spawnSync } from 'node:child_process'

/** 擬似端末を作る util-linux の script コマンドがあるか。macOS の script は引数の形が違うので使わない。 */
export const hasTerminal = /util-linux/.test(spawnSync('script', ['--version'], { encoding: 'utf8' }).stdout ?? '')

const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`

/**
 * コマンドを端末から実行したときと同じ状態で動かす。answers の順に、画面に pattern が出るのを待ってから答えを入力する。
 * 答えの代わりに関数を渡すと、その関数を呼ぶ。関数が文字列を返したときは、それを入力する。
 * 質問が出ないまま止まったときは、待つ時間の上限でコマンドを終わらせ、それまでの画面を返す。
 */
export function runInTerminal(command: string[], options: { cwd: string; env: Record<string, string | undefined>; answers: [RegExp, string | (() => string | void)][]; timeoutMs?: number }) {
  return new Promise<{ status: number | null; output: string; unanswered: string[] }>(resolve => {
    const child = spawn('script', ['-qefc', command.map(quote).join(' '), '/dev/null'], { cwd: options.cwd, env: { ...options.env, TERM: 'xterm' } })
    const answers = [...options.answers]
    let output = '', read = 0
    const timer = setTimeout(() => child.kill('SIGKILL'), options.timeoutMs ?? 120_000)
    child.stdout.setEncoding('utf8').on('data', chunk => {
      output += chunk
      if (!answers[0]?.[0].test(output.slice(read))) return
      read = output.length
      const [, next] = answers.shift()!, answer = typeof next === 'function' ? next() : next
      if (answer === undefined) return
      // 質問を表示してから入力を受け付けるまでに間があるので、少し待ってから送る。
      setTimeout(() => child.stdin.write(`${answer}\r`), 100)
    })
    child.on('close', status => {
      clearTimeout(timer)
      resolve({ status, output: output.replaceAll('\r\n', '\n').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''), unanswered: answers.map(([pattern]) => String(pattern)) })
    })
  })
}
