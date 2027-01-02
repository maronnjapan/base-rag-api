import { spawnSync } from 'node:child_process'
import { cpSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { FunctionsConfig } from '../scripts/config.ts'
import { extractFunctions, type FunctionRow } from '../scripts/functions/index.ts'
import { project } from './project.ts'

/** 一時ディレクトリにファイルを置いて、行を取り出す。ID から行を求められるように、Map で返す。 */
function extract(files: Record<string, string>, functions: FunctionsConfig = { targets: { app: { directory: 'src' } } }) {
  const { root, exclude } = project(files)
  return new Map(extractFunctions(root, exclude, functions).map(row => [row.id, row]))
}
const idsOf = (rows: Map<string, FunctionRow>) => [...rows.keys()]
/** コードの前に置いた文。 */
const wordsOf = ({ text, code }: FunctionRow) => text.slice(0, -code.length - 1).split('\n')

describe('関数の行', () => {
  it('トップレベルの関数を 1 行にし、説明、行番号、呼び出す関数と呼び出される関数を付ける', () => {
    const rows = extract({
      'src/token.ts': [
        "import { sign as signJwt } from './crypto'",
        '',
        '/**',
        ' * アクセストークンを発行する。',
        ' * 署名には {@link signJwt} を使う。',
        ' *',
        ' * 有効期限は',
        ' * 1 時間である。',
        ' *',
        ' * @param subject 利用者の ID',
        ' * @spec RFC 9068 §2',
        ' */',
        'export async function issueToken(subject: string) {',
        '  const encode = (value: string) => encodeSubject(value)',
        '  return signJwt(encode(subject))',
        '}',
        '',
        'function encodeSubject(value: string) { return [value].map(normalize).join() }',
        'const normalize = (value: string) => trim(value)',
        'function trim(value: string) { return value.trim() }',
      ].join('\n'),
      'src/crypto/index.ts': "export { sign } from './sign'",
      'src/crypto/sign.ts': 'export function sign(text: string): string\nexport function sign(text: string, key?: string) {\n  return text + key\n}\n',
    })
    expect(idsOf(rows)).toEqual(['app:crypto/sign.ts#sign', 'app:token.ts#encodeSubject', 'app:token.ts#issueToken', 'app:token.ts#trim'])
    const code = 'export async function issueToken(subject: string) {\n  const encode = (value: string) => encodeSubject(value)\n  return signJwt(encode(subject))\n}'
    expect(rows.get('app:token.ts#issueToken')).toEqual({
      id: 'app:token.ts#issueToken', kind: 'function', root: 'app', file: 'token.ts', start: 13, end: 16, code,
      text: `issueToken\nアクセストークンを発行する。署名には \`signJwt\` を使う。\n有効期限は 1 時間である。\nRFC 9068 §2\n${code}`,
      links: { calls: ['app:token.ts#encodeSubject', 'app:crypto/sign.ts#sign'], implementations: [], calledBy: [] },
    })
    // 行にならない関数は、その中の呼び出しに置き換える。
    expect(rows.get('app:token.ts#encodeSubject')!.links).toEqual({ calls: ['app:token.ts#trim'], implementations: [], calledBy: ['app:token.ts#issueToken'] })
    // オーバーロードした関数では、本体のある宣言を行にする。
    expect(rows.get('app:crypto/sign.ts#sign')).toMatchObject({ start: 2, end: 4, links: { calls: [], calledBy: ['app:token.ts#issueToken'] } })
  })

  it('型のメンバーの実装を 1 行にし、メンバーの呼び出しを、型が合う実装に結び付ける', () => {
    const rows = extract({
      'src/store.ts': 'export interface Store {\n  /** 値を読む。 */\n  get(key: string): string\n  set(key: string, value: string): void\n}\n',
      'src/memory.ts': [
        "import type { Store } from './store'",
        'export type MemoryStore = { get(key: string): string; set(key: string, value: string): void; size(): number }',
        'export function createMemoryStore(): MemoryStore {',
        '  return {',
        '    get: key => read(key),',
        '    set() {},',
        '    size: () => 0,',
        '  }',
        '}',
        'function read(key: string) { return key }',
        'export class FileStore implements Store {',
        '  get(key: string) { return read(key) }',
        '  set() {}',
        '}',
        'export const other = { get: (key: string) => key }',
      ].join('\n'),
      'src/main.ts': [
        "import { createMemoryStore } from './memory'",
        "import type { Store } from './store'",
        'export function main() { return lookup(createMemoryStore()) }',
        "function lookup(store: Store) { return store.get('key') }",
      ].join('\n'),
    })
    const memory = 'app:memory.ts#createMemoryStore/MemoryStore.get', file = 'app:memory.ts#FileStore/Store.get'
    expect(idsOf(rows).filter(id => id.includes('/'))).toEqual(['app:memory.ts#FileStore/Store.get', 'app:memory.ts#FileStore/Store.set', memory, 'app:memory.ts#createMemoryStore/MemoryStore.set', 'app:memory.ts#createMemoryStore/MemoryStore.size'])
    expect(rows.get(file)).toMatchObject({ kind: 'implementation', start: 12, end: 12, text: 'Store.get\n値を読む。\n  get(key: string) { return read(key) }', links: { calls: ['app:memory.ts#read'] } })
    // MemoryStore の値は Store として渡されるので、Store のメンバーの呼び出しは、MemoryStore の実装にも届く。
    expect(rows.get('app:main.ts#lookup')!.links).toEqual({ calls: [], implementations: [file, memory], calledBy: ['app:main.ts#main'] })
    expect(rows.get(memory)!.links.calledBy).toEqual(['app:main.ts#lookup'])
  })

  it('クラス、アロー関数、default の関数、入れ子の関数は行にしない', () => {
    const rows = extract({
      'src/view.tsx': 'export default function Page() { return <Title /> }\nexport const Title = () => null\nexport class View {}\nexport function outer() {\n  function inner() { return 1 }\n  return inner()\n}\ndeclare function external(): void\n',
    })
    expect(idsOf(rows)).toEqual(['app:view.tsx#outer'])
  })
})

describe('対象の選び方', () => {
  const files = {
    'packages/core/package.json': '{ "name": "@shop/core", "exports": { ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js" }, "./price": "./dist/price.js" } }',
    'packages/core/src/index.ts': "export * from './price'\nexport interface Clock { now(): number }",
    'packages/core/src/price.ts': 'export function priceOf() { return 1 }',
    'packages/core/src/price.test.ts': 'function testPrice() {}',
    'packages/core/src/types.d.ts': 'declare function declared(): void',
    'apps/web/tsconfig.json': '{\n  // コメントを書ける。\n  "compilerOptions": { "module": "preserve", "strict": true, "paths": { "@/*": ["./src/*"] } },\n}',
    'apps/web/src/page.ts': "import { priceOf } from '@shop/core/price'\nimport { type Clock } from '@shop/core'\nimport { format } from '@/lib/format'\nexport function page(clock: Clock) { return format(priceOf() + clock.now()) }",
    'apps/web/src/lib/format.ts': "import type { Clock } from '@shop/core'\nexport function format(value: number) { return String(value) }\nexport function webClock(): Clock { return { now() { return 1 } } }",
    'apps/web/src/(shop)/.well-known/route.ts': 'export function route() {}',
    'apps/admin/src/clock.ts': "import type { Clock } from '@shop/core'\nexport function adminClock(): Clock { return { now() { return 2 } } }",
    'apps/admin/src/generated/client.ts': 'export function client() {}',
  }
  const targets: FunctionsConfig['targets'] = {
    core: { directory: 'packages/core/src', exclude: ['**/*.test.ts'], package: '@shop/core' },
    web: { directory: './apps/web/src/', app: true },
    admin: { directory: 'apps/admin', include: ['src/**/*.ts'], exclude: ['**/generated/**'], app: true },
  }

  it('対象ごとにディレクトリと glob で選び、tsconfig.json の paths とパッケージの名前をたどる', () => {
    const rows = extract(files, { targets })
    expect(idsOf(rows)).toEqual([
      'admin:src/clock.ts#adminClock', 'admin:src/clock.ts#adminClock/Clock.now', 'core:price.ts#priceOf',
      'web:lib/format.ts#format', 'web:lib/format.ts#webClock', 'web:lib/format.ts#webClock/Clock.now', 'web:page.ts#page',
    ])
    // app を true にした対象どうしでは、ほかのアプリの実装に結び付けない。
    expect(rows.get('web:page.ts#page')!.links).toEqual({ calls: ['web:lib/format.ts#format', 'core:price.ts#priceOf'], implementations: ['web:lib/format.ts#webClock/Clock.now'], calledBy: [] })
    const shared = extract(files, { targets: { ...targets, admin: { ...targets.admin, app: false } } })
    expect(shared.get('web:page.ts#page')!.links.implementations).toEqual(['admin:src/clock.ts#adminClock/Clock.now', 'web:lib/format.ts#webClock/Clock.now'])
  })

  it('対象のディレクトリが重なるときは内側の対象に入れ、記号の入った名前と、. で始まるディレクトリも選べる', () => {
    const rows = extract(files, { targets: { shop: { directory: 'apps/web/src/(shop)', include: ['.well-known/*.ts'] }, all: { directory: '.', include: ['apps/web/src/**/*.ts', 'apps/web/src/(shop)/.well-known/*.ts'] } } })
    expect(idsOf(rows)).toEqual(['all:apps/web/src/lib/format.ts#format', 'all:apps/web/src/lib/format.ts#webClock', 'all:apps/web/src/page.ts#page', 'shop:.well-known/route.ts#route'])
  })

  it('対象が収集元の下にないときと、ファイルがないときは、対象の名前を付けて失敗する', () => {
    expect(() => extract(files, { targets: { out: { directory: '../' } } })).toThrow('functions.targets.out.directory is not a directory under root: ../')
    expect(() => extract(files, { targets: { none: { directory: 'packages/none' } } })).toThrow('functions.targets.none.directory')
    expect(() => extract(files, { targets: { core: { directory: 'packages/core', include: ['lib/**/*.ts'] } } })).toThrow('No TypeScript files match functions.targets.core')
    expect(() => extract(files, { targets: { web: { directory: 'apps/web/src', package: '@shop/web' } } })).toThrow('No package.json for the package @shop/web')
  })
})

describe('コードの外に書いた説明', () => {
  const files = {
    'comments.json': JSON.stringify([
      { id: 'hono:login.ts#login', ja: ['利用者を確かめる。', '', '失敗したら、もう一度入力させる。', '@spec OIDC Core 1.0 §3.1.2.3'], en: 'Check the user.' },
      { id: 'hono:login.ts#Users.find', en: ['Find a user.', 'The name is unique.'] },
      { id: 'hono:login.ts#logout', ja: '' },
      { id: 'login-note', ja: '名前は小文字にそろえる。' },
      { id: 'long-note', ja: ['1 行目', '2 行目'] },
    ]),
    'apps/hono/login.ts': '/** 使わない説明 */\nexport function login(users: Users) {\n  // [^login-note]\n  // [^long-note]\n  return users.find("a")\n}\nexport interface Users { find(name: string): string }\n/** コードに書いた説明 */\nexport function logout() {}\n',
    'apps/next/auth/login.ts': 'export function login(users: Users) {\n  return users.find("b")\n}\nexport interface Users { find(name: string): string }\nexport const users: Users = { find: name => name }\n',
  }
  const targets = { hono: { directory: 'apps/hono' }, next: { directory: 'apps/next' } }

  it('コメントのファイルから、宣言、メンバー、文の説明を読み、対になるディレクトリの説明も使う', () => {
    const rows = extract(files, { targets, comments: { file: 'comments.json', languages: ['ja', 'en'], twins: { 'apps/next/auth': 'apps/hono' } } })
    const words = ['login', '利用者を確かめる。', '失敗したら、もう一度入力させる。', 'OIDC Core 1.0 §3.1.2.3']
    expect(wordsOf(rows.get('hono:login.ts#login')!)).toEqual(words)
    expect(wordsOf(rows.get('next:auth/login.ts#login')!)).toEqual(words)
    expect(wordsOf(rows.get('next:auth/login.ts#users/Users.find')!)).toEqual(['Users.find', 'Find a user. The name is unique.'])
    expect(wordsOf(rows.get('hono:login.ts#logout')!)).toEqual(['logout', 'コードに書いた説明'])
    // 印は 1 行の文だけに置き換えるので、行番号は変わらない。
    expect(rows.get('hono:login.ts#login')).toMatchObject({ start: 2, end: 6, code: 'export function login(users: Users) {\n  // 名前は小文字にそろえる。\n  // [^long-note]\n  return users.find("a")\n}' })
    expect(wordsOf(extract(files, { targets, comments: { file: 'comments.json', languages: ['en'] } }).get('hono:login.ts#login')!)).toEqual(['login', 'Check the user.'])
  })

  it('コメントのファイルの形が違うときは、失敗する', () => {
    const comments = { file: 'comments.json', languages: ['ja'] }
    expect(() => extract({ ...files, 'comments.json': '{}' }, { targets, comments })).toThrow('comments.json is not an array of comments')
    expect(() => extract({ ...files, 'comments.json': '[{ "id": "a", "ja": 1 }]' }, { targets, comments })).toThrow('comments.json has an invalid comment: {"id":"a","ja":1}')
  })

  it('手順の説明を、手順の関数と、それを呼び出す関数に付ける', () => {
    const rows = extract({
      'src/steps/check.ts': "import { step } from '../step'\nexport const meta = step({ id: 'check', function: 'check', label: '入力を確かめる', spec: 'RFC 6749 §4.1.1' })\nexport function check() {}",
      'src/steps/save.ts': "import { step } from '../step'\nexport { store } from '../db'\nexport const meta = step({ id: 'save', function: 'store' } as const)",
      'src/step.ts': 'export const step = <T>(value: T) => value',
      'src/db.ts': 'export function store() {}',
      'src/pipeline.ts': "import { check } from './steps/check'\nimport { store } from './steps/save'\n/** 注文を受け付ける。 */\nexport function order() { check(); store() }",
    }, { targets: { app: { directory: 'src' } }, steps: 'step' })
    expect(wordsOf(rows.get('app:pipeline.ts#order')!)).toEqual(['order', '[check] 入力を確かめる — RFC 6749 §4.1.1', '[save] save', '注文を受け付ける。'])
    expect(wordsOf(rows.get('app:steps/check.ts#check')!)).toEqual(['check', '[check] 入力を確かめる — RFC 6749 §4.1.1'])
    expect(wordsOf(rows.get('app:db.ts#store')!)).toEqual(['store', '[save] save'])
  })
})

describe('pnpm functions', () => {
  it('rag.config.ts の functions で選んだ対象の行を、JSONL に書き出す', () => {
    const { dir } = project({ 'lib/a.ts': 'export function a() { return b() }\nfunction b() {}\n', 'lib/a.test.ts': 'function inTest() {}\n', 'other/c.ts': 'function c() {}\n' })
    const original = join(import.meta.dirname, '../../..')
    for (const path of ['workers/api/scripts', 'workers/api/src']) cpSync(join(original, path), join(dir, path), { recursive: true })
    symlinkSync(join(original, 'workers/api/node_modules'), join(dir, 'workers/api/node_modules'))
    const run = (functions: string, ...args: string[]) => {
      writeFileSync(join(dir, 'rag.config.ts'), readFileSync(join(original, 'rag.config.ts'), 'utf8').replace("root: 'repositories/hono',", `root: 'repo', ${functions}`))
      return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(dir, 'workers/api/scripts/build-functions.ts'), ...args], { encoding: 'utf8' })
    }
    const idsIn = (file: string) => readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line).id)

    expect(run('')).toMatchObject({ status: 1, stderr: expect.stringContaining('README.md の「関数ごとに登録する」') })
    const functions = "functions: { targets: { app: { directory: 'lib', exclude: ['**/*.test.ts'] } } },"
    expect(run(functions)).toMatchObject({ status: 0, stdout: `  app: 2 行\n2 行を書き出しました: ${join(dir, 'data/functions.jsonl')}\n` })
    expect(idsIn(join(dir, 'data/functions.jsonl'))).toEqual(['app:a.ts#a', 'app:a.ts#b'])
    expect(run(functions, join(dir, 'out/rows.jsonl')).status).toBe(0)
    expect(idsIn(join(dir, 'out/rows.jsonl'))).toEqual(['app:a.ts#a', 'app:a.ts#b'])
    expect(run(functions.replace("'lib'", "'libs'"))).toMatchObject({ status: 1, stderr: expect.stringContaining('libs') })
  })
})
