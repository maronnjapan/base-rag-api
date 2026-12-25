/**
 * What the session resolver of this OP reads (the sessionResolver of the
 * dependencies, used for SSO, prompt=none and max_age: OIDC Core 1.0
 * §3.1.2.1 / §3.1.2.3).
 *
 * The resolver takes the values the edge took out of the request, not the
 * request itself, so the authorize steps that call it run without a
 * framework. By default that is the Cookie header alone. An app whose
 * sessions need another value of the request (a header of its own, say) adds
 * a member to SessionRequestInput:
 *
 *   declare module './oidc-provider/session.js' {
 *     interface SessionRequestInput { deviceId: string | null }
 *   }
 *
 * and supplies customSessionRequestInputOf at the edge, which takes the
 * added members out of the request (edge.ts): the option of applyOidc(),
 * or in the Next.js output the function of that name in
 * provider.ts. Once a member is added, the type check requires it.
 *
 * The session id is the value of the session cookie, and whoever presents it
 * is signed in as the End-User. What the provider tells the clients about a
 * session (the sid of OIDC Front-Channel Logout 1.0 and Back-Channel Logout
 * 1.0) is sessionIdClaimOf() of it, never the session id itself.
 */
import type { SessionResolver } from './core/index.js';

/** The values of a request the session resolver reads. */
export interface SessionRequestInput {
  /** The value of the Cookie header; null when the request has none. */
  cookie: string | null;
}

/** The members an app added to SessionRequestInput: everything but the Cookie header. */
export type CustomSessionRequestInput = Omit<SessionRequestInput, 'cookie'>;

/** The session resolver of this OP: it finds the session from SessionRequestInput. */
export type ProviderSessionResolver = SessionResolver<SessionRequestInput>;

/**
 * ブラウザのセッションをクライアントに示す `sid` の値を、セッション ID から計算して返す。
 *
 * 値は、`sid:` とセッション ID をつないだ文字列の SHA-256 を、パディングなしの base64url で表した 43 文字である。
 * セッション ID は `session_id` の Cookie の値そのもので、持っていればそのエンドユーザーとして SSO を受けられるので、ID トークンやログアウトの通知にはそのまま入れない。
 * SHA-256 は一方向なので、`sid` からセッション ID は求められない。
 * 同じセッション ID からは同じ値が返るので、認可エンドポイント、トークンエンドポイント、ログアウトのエンドポイントのどこで計算しても、ID トークンと通知の `sid` が揃う。
 * 前に付ける `sid:` は、ほかの用途で同じセッション ID の SHA-256 を計算しても、`sid` と同じ値にならないようにするためのものである。
 *
 * @spec OIDC Back-Channel Logout 1.0 §2.1
 * @spec OIDC Front-Channel Logout 1.0 §3
 */
export async function sessionIdClaimOf(sessionId: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`sid:${sessionId}`));
  let binary = '';
  for (const byte of new Uint8Array(digest)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
