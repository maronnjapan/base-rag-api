import type { AuthTransaction, AuthorizationCodeData } from '../../../core/index.js';
import type { AuthSessionInfo } from '../../../store.js';
import { step } from '../../step.js';
import type { ProviderDependencies } from '../../../dependencies.js';
import { recordLoggedInClient } from '../../../logged-in-clients.js';

export const meta = step({
  id: 'record-consent',
  endpoint: 'consent',
  kind: 'persist',
  label: '同意とグラントを記録する',
  spec: 'OIDC Core 1.0 §3.1.2.4',
  function: 'recordConsentDecision',
  calls: ['consentResolver.recordConsent', 'consentResolver.recordGrant'],
  consumes: ['transactionId', 'transaction', 'session', 'authCodeData', 'grantedScope'],
  produces: [],
  removable: false,
});

/**
 * 同意とグラントを記録し、認証セッションを削除する。
 *
 * 同意を記録しておくと、後の `prompt=none` のリクエストや、操作を求めない SSO のリクエストで、同意画面を出さずに同意を確かめられる。
 * グラントを同意に記録しておくと、その同意を取り消したときに、グラントから発行したトークンも失効させられる。
 * 記録は `consentResolver` の `recordConsent()` と `recordGrant()` を通して行うので、保存先を独自のストアに差し替えられる。
 * どちらのメソッドも、リゾルバにないときは呼ばない。
 * 機能のどれかがブラウザのセッションをクライアントに示すときは、ログインで確立したか再利用したセッションに、クライアントも記録する（`recordLoggedInClient()`）。
 * ログアウトのエンドポイントは、そのセッションを終えるときに、記録したクライアントへのログアウトの通知を機能に任せる。
 *
 * 削除するのは、ログインのステップから引き渡された認証セッションだけである。
 * ブラウザの OP のセッションは残すので、SSO は引き続き使える。
 *
 * @spec OIDC Core 1.0 §3.1.2.1
 * @spec OIDC Core 1.0 §3.1.2.4
 * @spec OIDC Back-Channel Logout 1.0 §2.3
 */
export async function recordConsentDecision(
  deps: Pick<ProviderDependencies, 'authSessionStore' | 'consentResolver' | 'browserSessionStore'>,
  transactionId: string,
  transaction: AuthTransaction,
  session: AuthSessionInfo,
  // The grant of the code — or of the tokens the Implicit Flow returns in its place.
  grant: Pick<AuthorizationCodeData, 'grantId'>,
  grantedScope: string[],
): Promise<void> {
  const authSessionStore = deps.authSessionStore;
  const consentResolver = deps.consentResolver;
  await consentResolver.recordConsent?.(session.subject, transaction.clientId, grantedScope);
  await consentResolver.recordGrant?.(
    session.subject,
    transaction.clientId,
    grant.grantId,
  );
  // ログアウトのエンドポイントがこのセッションを終えるときに知らせるため、セッションにクライアントを記録する（Back-Channel Logout 1.0 §2.3）。
  await recordLoggedInClient(deps, session.sessionId, transaction.clientId);
  await authSessionStore.delete(transactionId);
}
