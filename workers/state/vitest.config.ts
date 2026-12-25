import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'

// テストは workerd の中で実行される。バインディングは cloudflare.config.ts（mode は test）から作られる。
export default defineConfig({ plugins: [cloudflareTest({ config: true })] })
