// `cloudflare:test` の型を読み込む。tsconfig.json の types に入れずに、テストだけで使う。
/// <reference types="@cloudflare/vitest-plugin/types" />

declare module '*.sql?raw' {
  const content: string
  export default content
}
