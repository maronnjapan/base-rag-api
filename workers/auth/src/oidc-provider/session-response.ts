/**
 * What the features add to a successful authorization response of a browser
 * session (the session.authorizationResponse hook of features/feature.ts),
 * such as session_state and the browser state cookie of session-management
 * (OpenID Connect Session Management 1.0 §2). Error responses never get them.
 *
 * The browser flows call sessionResponseExtrasOf() where they build a
 * successful authorization response: the issue-authorization-code step of
 * /authorize (for the code, and for the response type handler of the
 * Implicit or Hybrid Flow), the build-authorization-response step of
 * /consent (for the code), and the consent steps of the Implicit and Hybrid
 * Flows. A module the feature.ts of a feature imports (the response type
 * handlers) must not reach features/enabled.ts (see logged-in-clients.ts), so
 * issue-authorization-code works the extras out for the handlers.
 */
import { features } from './features/enabled.js';
import { authorizationResponseExtrasOf, type AuthorizationResponseExtras } from './features/feature.js';

/**
 * 成功の認可レスポンスに機能が足すパラメーターと Cookie を返す。
 *
 * 有効な機能の `session.authorizationResponse` を、機能の順に呼ぶ（`authorizationResponseExtrasOf()`）。
 * セッション ID がないとき（`sessionId` を返さない `sessionResolver` に差し替えたときなど）は、機能を呼ばず、空のパラメーターと空の配列を返す。
 *
 * @spec OpenID Connect Session Management 1.0 §2
 */
export async function sessionResponseExtrasOf(
  sessionId: string | undefined,
  response: { clientId: string; redirectUri: string },
): Promise<AuthorizationResponseExtras> {
  if (!sessionId) return { parameters: {}, cookies: [] };
  return authorizationResponseExtrasOf(features, { ...response, sessionId });
}
