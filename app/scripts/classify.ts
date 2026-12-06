/** ファイルパスから保存先の Index を決める既定のルール (SPEC §11)。LLM を使わない決定的な処理。 */
export function classify(path: string) {
  if (/\.mdx?$/i.test(path)) return 'docs'
  if (/(^|\/)(__tests__|tests?|specs?|__snapshots__)\//i.test(path)) return 'tests'
  if (/\.(test|spec)\.[^.]+$/i.test(path)) return 'tests'
  return 'source'
}
