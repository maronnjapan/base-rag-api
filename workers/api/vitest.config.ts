import { defineConfig } from 'vitest/config'

// API Worker のテストは、バインディングを偽物に差し替えて Node.js で動かす。
export default defineConfig({ test: { environment: 'node', include: ['test/**/*.test.ts'] } })
