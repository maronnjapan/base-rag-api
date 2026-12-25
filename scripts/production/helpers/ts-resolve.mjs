// maronn-oidc が生成した OP のコードを、Node.js でそのまま読み込めるようにします。
//
// 生成されたコードは、TypeScript のファイルを `./database.js` のように `.js` の名前で import しています。
// Node.js は拡張子を読み替えないので、`.js` の名前で頼まれたときに、同じ場所の `.ts` を探して渡します。
// このファイルは、register.mjs を実行するときに --import で読み込みます。
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

registerHooks({
  resolve(specifier, context, nextResolve) {
    const relativeJs = (specifier.startsWith('./') || specifier.startsWith('../')) && specifier.endsWith('.js')
    if (relativeJs && context.parentURL?.startsWith('file:')) {
      const candidate = new URL(`${specifier.slice(0, -3)}.ts`, context.parentURL)
      if (existsSync(fileURLToPath(candidate))) return { url: candidate.href, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})
