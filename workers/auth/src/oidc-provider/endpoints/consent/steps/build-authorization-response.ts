import type { AuthTransaction } from '../../../core/index.js';
import { buildClearedTransactionCookie } from '../../../cookies.js';
import { sessionResponseExtrasOf } from '../../../session-response.js';
import type { AuthSessionInfo } from '../../../store.js';
import {
  plainQueryResponse,
  restoreResponseMode,
  type ResponseModeTransaction,
} from '../../authorize/response-mode.js';
import type { ConsentOutcome } from '../screen.js';
import { step } from '../../step.js';
import type { ProviderDependencies } from '../../../dependencies.js';

export const meta = step({
  id: 'build-authorization-response',
  endpoint: 'consent',
  kind: 'transform',
  label: '認可レスポンスを組み立てる',
  spec: 'RFC 9207 §2',
  function: 'buildApprovedConsentRedirect',
  consumes: ['transaction', 'responseParams', 'authCodeData', 'session', 'issuer'],
  produces: ['outcome'],
  removable: false,
});

/**
 * 認可レスポンスを、求められたレスポンスモードで作る。
 *
 * `/authorize` のステップが機能のレスポンスモードをトランザクションに記録していれば、その機能がレスポンスモードを復元して認可レスポンスを作る（endpoints/authorize/response-mode.ts の `restoreResponseMode()`）。
 * 例えば JARM では、パラメータを署名して 1 つの `response` クエリパラメータにまとめ、その `iss` クレームが RFC 9207 の発行者を示す（JARM §2.3.1）。
 * `form_post` のレスポンスモード（OAuth 2.0 Form Post Response Mode）では、パラメータを HTML のフォームから送る。
 * 記録がなければ、パラメータをリダイレクト URI のクエリに入れ、`iss` を加える（RFC 9207 §2）。
 * `iss` があると、クライアントはレスポンスを返した発行者が想定どおりかを確かめられる。
 *
 * 返す結果には、トランザクションの Cookie を消す `Set-Cookie` の値を付け、その後に `cookies` の値を付ける。
 * 承認の成功の応答では、`buildApprovedConsentRedirect()` が、機能が足すパラメーター（Session Management の `session_state` など）を `parameters` に入れ、Cookie を `cookies` で渡す。
 * 拒否の応答（`deny-authorization.ts`）は、どちらも渡さずにこの関数を呼ぶ。
 *
 * @throws {Error} トランザクションに記録されたレスポンスモードを、有効などの機能も扱わないとき（トランザクションの途中で設定が変わったときなど）。
 * @spec RFC 9207 §2
 * @spec OpenID Connect Session Management 1.0 §2
 */
export async function buildConsentRedirect(
  deps: ProviderDependencies,
  transaction: AuthTransaction,
  redirectUri: string,
  parameters: Record<string, string | undefined>,
  issuer: string,
  cookies: readonly string[] = [],
): Promise<ConsentOutcome> {
  const responseMode = restoreResponseMode(deps, transaction as ResponseModeTransaction);
  const response = responseMode
    ? await responseMode.respond(redirectUri, parameters)
    : plainQueryResponse(redirectUri, parameters, issuer);
  return { kind: 'authorization_response', response, cookies: [buildClearedTransactionCookie(), ...cookies] };
}

/**
 * 同意の後の成功の認可レスポンスを、機能が足すパラメーターと Cookie を加えて作る。
 *
 * 有効な機能の `session.authorizationResponse` を、ブラウザのセッション ID、クライアント、redirect_uri で呼び（`sessionResponseExtrasOf()`）、返ったパラメーターを `parameters` の前に置いて `buildConsentRedirect()` に渡す。
 * 同じ名前のパラメーターがあれば、`parameters`（認可コードと `state`）の値が勝つ。
 * 返ったパラメーターは、レスポンスモードで符号化する前に加えるので、JARM では JWT の中に入る。
 * 返った Cookie は、トランザクションの Cookie を消す `Set-Cookie` の後に付ける。
 * セッション ID がないセッションでは、機能を呼ばず、`buildConsentRedirect()` と同じ応答を返す。
 *
 * @throws {Error} `buildConsentRedirect()` が投げるとき、または機能のフックが投げたとき。
 * @spec RFC 9207 §2
 * @spec OpenID Connect Session Management 1.0 §2
 */
export async function buildApprovedConsentRedirect(
  deps: ProviderDependencies,
  transaction: AuthTransaction,
  session: AuthSessionInfo,
  redirectUri: string,
  parameters: Record<string, string | undefined>,
  issuer: string,
): Promise<ConsentOutcome> {
  const extras = await sessionResponseExtrasOf(session.sessionId, { clientId: transaction.clientId, redirectUri });
  return buildConsentRedirect(deps, transaction, redirectUri, { ...extras.parameters, ...parameters }, issuer, extras.cookies);
}
