/** ファイルのパスから資料の種類を決める、既定のルール（SPEC §11）。LLM を使わないので、同じパスの結果はいつも同じになる。 */
export function classify(path: string) {
  if (/\.mdx?$/i.test(path)) return 'docs'
  if (/(^|\/)(__tests__|tests?|specs?|__snapshots__)\//i.test(path)) return 'tests'
  if (/\.(test|spec)\.[^.]+$/i.test(path)) return 'tests'
  return 'source'
}
