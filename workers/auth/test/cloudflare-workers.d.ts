// テストは workerd の中で動く。型検査は DOM の型で行うので、テストが使う部分だけをここで宣言する。
declare module 'cloudflare:workers' {
  export const env: import('../src/env.ts').AuthEnv
}

declare module '*.sql?raw' {
  const content: string
  export default content
}
