// cf build が書き出した Build Output から、デプロイに必要な情報を JSON で出力します。
//
// Worker が必要とするシークレットの名前は、ここで設定（cloudflare.config.ts の bindings.secret()）から読み取ります。
// スクリプトに名前を書き写さないので、設定にシークレットを足しても、スクリプトを直す必要がありません。
//
// 使い方: node build-output.mjs <Worker のフォルダー>
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'

const workerDir = process.argv[2]
if (!workerDir) {
  console.error('使い方: node build-output.mjs <Worker のフォルダー>')
  process.exit(1)
}

const outputDir = join(workerDir, '.cloudflare', 'output', 'v1')
const configFile = join(outputDir, 'workers', 'default', 'worker.config.json')
if (!existsSync(configFile)) {
  console.error(`Build Output がありません: ${configFile}`)
  process.exit(1)
}

function filesUnder(dir) {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap(entry => (entry.isDirectory() ? filesUnder(join(dir, entry.name)) : [join(dir, entry.name)]))
}

// 書き出されたファイルの名前と内容から、ハッシュを計算します。前回のデプロイと同じ内容かどうかを見分けるために使います。
const hash = createHash('sha256')
for (const file of filesUnder(outputDir).sort()) {
  hash.update(`${relative(outputDir, file)}\0`)
  hash.update(readFileSync(file))
  hash.update('\0')
}

const config = JSON.parse(readFileSync(configFile, 'utf8'))
const buildContext = JSON.parse(readFileSync(join(outputDir, 'config.json'), 'utf8')).buildContext ?? {}
const env = Object.entries(config.env ?? {})
const namesOf = type => env.filter(([, binding]) => binding?.type === type).map(([name]) => name)

console.log(JSON.stringify({
  name: config.name,
  mode: buildContext.mode ?? '',
  domains: config.domains ?? [],
  secrets: namesOf('secret'),
  texts: Object.fromEntries(env.filter(([, binding]) => binding?.type === 'text').map(([name, binding]) => [name, binding.value])),
  fingerprint: hash.digest('hex'),
}))
