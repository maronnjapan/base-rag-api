/**
 * `name` の値を、プロセス全体で一度だけ作って返す。
 *
 * 値は `globalThis` に `name` の名前で保存し、最初の呼び出しだけが `create()` を呼ぶ。
 * 以後の呼び出しは、どのモジュールからでも、その値を返す。
 *
 * フレームワークによっては、同じモジュールを二度以上読み込む（Next.js は、ルートハンドラ、サーバーアクションとページ、`instrumentation.ts` の層ごとに一度ずつ読み込む）。
 * モジュールの最上位で作った値は読み込みごとに別のものになるので、起動時に書き換えた設定がリクエストの処理に届かない。
 * 起動時にアプリが書き換える設定と、プロセスで一つでなければならない値は、この関数で作る。
 */
export function shared<T>(name: string, create: () => T): T {
  const registry = globalThis as typeof globalThis & { __oidcShared?: Map<string, unknown> };
  const values = (registry.__oidcShared ??= new Map<string, unknown>());
  if (!values.has(name)) values.set(name, create());
  return values.get(name) as T;
}
