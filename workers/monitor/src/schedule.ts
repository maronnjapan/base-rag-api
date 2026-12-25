/**
 * 定期処理の時刻（Cron 式）。`cloudflare.config.ts` と `index.ts` が、同じ値を使う。
 * 実行のときに渡される `controller.cron` をこの値と比べて、処理を選ぶ。
 */
export const CRON_CHECKS = '* * * * *'
export const CRON_PROBE = '*/15 * * * *'
