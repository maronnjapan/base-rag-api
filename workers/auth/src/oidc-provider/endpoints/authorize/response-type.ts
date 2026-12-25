/**
 * What the authorization endpoint returns for the response_type of a request.
 *
 * Every provider answers response_type=code with an authorization code (OIDC
 * Core 1.0 §3.1.2.5). A feature that answers other response types — the
 * Implicit Flow's id_token and id_token token (OIDC Core 1.0 §3.2), the
 * Hybrid Flow's code id_token, code token and code id_token token (§3.3) —
 * adds an AuthorizationResponseTypeHandler to the authorize.responseTypes entry of its
 * feature.ts: validate-request accepts its response types, discovery
 * advertises them, and the issue-authorization-code step hands an
 * authenticated request of one of them to the handler.
 *
 * With config.requireSenderConstrainedAccessTokens (FAPI 2.0 Security Profile
 * §5.3.2.1), the response types that return an access token from the
 * authorization endpoint (those with token) are not answered: such a token
 * cannot be bound to a DPoP key or a client certificate.
 *
 * Only the request that needs no screen (prompt=none, or SSO with prior
 * consent) reaches the handler: its code is issued inside the blocks of
 * authenticate-silently and reuse-session, where no block of a feature can
 * sit. /consent runs a block of the feature itself.
 */
import { responseTypeIncludes, type AuthorizationResponseType, type AuthTransaction, type SessionInfo } from '../../core/index.js';
import type { ProviderConfig } from '../../config.js';
import { features } from '../../features/enabled.js';
import { responseTypesOf, type AuthorizationResponseExtras } from '../../features/feature.js';
import type { ProviderDependencies } from '../../dependencies.js';
import type { AuthorizationOutcome } from './outcome.js';
import type { AuthorizationResponseMode } from './response-mode.js';

/** An authenticated request that needs no screen, as issue-authorization-code hands it to a handler. */
export interface AuthorizationResponseInput {
  transactionId: string;
  transaction: AuthTransaction;
  session: SessionInfo;
  issuer: string;
  /** The response mode the request asked for; undefined for the default one of its response type. */
  responseMode: AuthorizationResponseMode | undefined;
  /**
   * The sid the ID Tokens of the response carry (OIDC Front-Channel Logout
   * 1.0 §3, Back-Channel Logout 1.0 §2.1), as issue-authorization-code works
   * it out with idTokenSidOf() (logged-in-clients.ts); undefined: no sid. The
   * handler takes it rather than reading features/enabled.ts, which loads the
   * feature.ts of the handler.
   */
  sid: string | undefined;
  /**
   * What the features add to the successful response (session_state and the
   * browser state cookie of session-management), as issue-authorization-code
   * works it out with sessionResponseExtrasOf() (session-response.ts). The
   * handler puts the parameters into the response before its response mode
   * encodes it, and the cookies into the outcome; an error response gets
   * neither.
   */
  extras: AuthorizationResponseExtras;
}

/** A response type a feature answers besides code. */
export interface AuthorizationResponseTypeHandler {
  /** The response_type values it answers, as core's normalizeResponseType() writes them. */
  readonly names: readonly AuthorizationResponseType[];
  /**
   * Finish the transaction and answer the request with what the response type
   * returns, in place of the authorization code. It throws when it cannot
   * (an AuthorizationError goes back to the client as an error response), so
   * an outcome it returns has handed a grant to the client:
   * issue-authorization-code then records the client in the browser session.
   */
  respond(deps: ProviderDependencies, input: AuthorizationResponseInput): Promise<AuthorizationOutcome>;
}

/**
 * OP が応答するレスポンスタイプの一覧を返す。
 *
 * 一覧は、`code` と、有効な機能が応答するレスポンスタイプからなる。
 * 設定の `requireSenderConstrainedAccessTokens` が `true` のときは、認可エンドポイントからアクセストークンを返すレスポンスタイプ（`token` を含むもの）を除く。
 * 認可エンドポイントから返すアクセストークンは、DPoP の鍵にもクライアント証明書にも束縛できないためである。
 * 認可リクエストの検証、動的クライアント登録のメタデータの検証、ディスカバリーの `response_types_supported` に使う。
 * 除いたレスポンスタイプの認可リクエストは、認可リクエストの検証が `unsupported_response_type` で拒否する。
 *
 * @spec FAPI 2.0 Security Profile §5.3.2.1
 * @spec RFC 6749 §4.2.2.1
 */
export function supportedResponseTypes(
  config: Pick<ProviderConfig, 'requireSenderConstrainedAccessTokens'>,
): AuthorizationResponseType[] {
  const answered: AuthorizationResponseType[] = ['code', ...responseTypesOf(features).flatMap((handler) => handler.names)];
  if (!config.requireSenderConstrainedAccessTokens) return answered;
  return answered.filter((responseType) => !responseTypeIncludes(responseType, 'token'));
}

/**
 * レスポンスタイプに応答する機能のハンドラを返す。
 *
 * 引数は、検証済みのリクエストの `response_type` である。
 * `code` など、どの機能も応答しないレスポンスタイプには `undefined` を返す（`code` には OP 自身が認可コードで応答する）。
 */
export function responseTypeHandlerOf(responseType: string): AuthorizationResponseTypeHandler | undefined {
  return responseTypesOf(features).find((handler) => (handler.names as readonly string[]).includes(responseType));
}
