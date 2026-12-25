/**
 * Ending a browser session at the logout endpoint (RP-Initiated Logout 1.0
 * §2), and handing the ended session to the features that act on it (the
 * session.ended hook of features/feature.ts): a logout feature notifies the
 * clients the session logged into (OIDC Front-Channel Logout 1.0 §3,
 * Back-Channel Logout 1.0 §2.3), and adds the cookies and the logout URIs
 * the answer of the logout endpoint carries.
 *
 * The steps of the logout endpoint belong to the rp-initiated-logout feature,
 * which must not import another feature, so they reach the features through
 * this module of the base, which reads the list of features/enabled.ts.
 */
import type { ProviderDependencies } from './dependencies.js';
import { features } from './features/enabled.js';
import { sessionEndedOf, type SessionEndedDependencies, type SessionEndedInput } from './features/feature.js';
import { sessionIdClaimOf } from './session.js';

/** What the features add to the answer of the logout endpoint for the session it ended. */
export interface EndedBrowserSession {
  /** Set-Cookie values the answer carries, after the ones of the logout endpoint. */
  cookies: string[];
  /** URIs the logout page opens, one iframe each (OIDC Front-Channel Logout 1.0 §3). */
  frontchannelLogoutUris: string[];
}

/**
 * ブラウザのセッションを削除し、終えたセッションを機能の `session.ended` に渡して、機能が応答に足すものを返す。
 *
 * 削除する前に、セッションのエンドユーザー（`subject`）と、セッションにログインしたクライアント（`listClients()`）を読む。
 * 削除した後に、機能の順に `sessionEndedOf()` を一つずつ呼び、セッション ID、`sid`（`sessionIdClaimOf()`）、エンドユーザー、クライアントを渡す。
 * 返すのは、機能が返した `Set-Cookie` の値と、ログアウトの画面が iframe で開く URI で、どちらも機能の順に並べる。
 *
 * セッション ID がないか空のときは、何も削除せず、機能も呼ばない。
 * ストアにセッションがないとき（期限が切れた、すでにログアウトした）は、セッションの記録を削除するだけで、機能は呼ばない。
 * 終えたセッションのエンドユーザーが分からなければ、機能はログアウトを知らせられないからである。
 *
 * 機能の `session.ended` が投げたエラーは、ログアウトを止めない。
 * セッションはもう削除したので、エラーを投げるとエンドユーザーにはログアウトが失敗したように見えるが、実際にはログアウトしている。
 * そのため、機能の ID だけを `console.warn` に書き、その機能の分を除いて、次の機能を呼ぶ。
 * エラーの内容は、クライアントの URI やトークンを含みうるので書かない。
 *
 * @spec RP-Initiated Logout 1.0 §2
 * @spec OIDC Front-Channel Logout 1.0 §3
 * @spec OIDC Back-Channel Logout 1.0 §2.3
 */
export async function endBrowserSession(
  deps: Pick<ProviderDependencies, 'browserSessionStore'> & SessionEndedDependencies,
  sessionId: string | undefined,
): Promise<EndedBrowserSession> {
  const ended: EndedBrowserSession = { cookies: [], frontchannelLogoutUris: [] };
  if (!sessionId) return ended;
  const session = await deps.browserSessionStore.get(sessionId);
  const clientIds = session === undefined ? [] : await deps.browserSessionStore.listClients(sessionId);
  await deps.browserSessionStore.delete(sessionId);
  if (session === undefined) return ended;

  const input: SessionEndedInput = {
    sessionId,
    sid: await sessionIdClaimOf(sessionId),
    subject: session.subject,
    clientIds,
  };
  // 一つの機能の失敗で、ほかの機能の通知や Cookie を落とさないように、機能ごとに呼ぶ。
  for (const feature of features) {
    try {
      const result = await sessionEndedOf([feature], deps, input);
      ended.cookies.push(...result.cookies);
      ended.frontchannelLogoutUris.push(...result.frontchannelLogoutUris);
    } catch {
      console.warn(`[oidc-provider] the session.ended hook of the feature ${feature.id} failed; the logout went on without it`);
    }
  }
  return ended;
}
