/**
 * Response helpers shared by the screens (the page.tsx of the endpoints and
 * features).
 *
 * The steps of a screen describe what to do (which screen to show, where to
 * send the browser, which cookies to set) as an outcome and never build the
 * answer. The helpers below are how a page turns that outcome into one.
 */
import type { ProviderResponse } from '../http.js';

/**
 * レスポンスに Cookie を足して返す。
 *
 * `cookies` の値は、それぞれ別の `Set-Cookie` ヘッダーになる。
 * 画面を描くビューは、Cookie を扱わなくてよい。
 */
export function withCookies(response: ProviderResponse, cookies: readonly string[]): ProviderResponse {
  return { ...response, cookies: [...response.cookies, ...cookies] };
}

/**
 * `location` へリダイレクトし、Cookie を設定する。
 *
 * ステータスコードは `status` で、渡さなければ 302 である。
 * `cookies` の値は、それぞれ別の `Set-Cookie` ヘッダーになる。
 */
export function redirectWithCookies(
  location: string,
  cookies: readonly string[] = [],
  status = 302,
): ProviderResponse {
  return { status, headers: { Location: location }, cookies, body: null };
}
