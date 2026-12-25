/**
 * Authorization endpoint (screen routing layer).
 *
 * GET|POST /authorize is the browser's entry into the flow, and every answer it
 * gives is a redirect or a screen: back to the client with the authorization
 * response (a redirect, or the form a form_post response is posted from), on
 * to /login or /consent, or the OP's own error page. Deciding
 * WHICH of those applies — the whole OIDC Core 1.0 §3.1.2 validation pipeline,
 * SSO, prompt=none — is processAuthorizationRequest() in pipeline.ts; this
 * file only turns its outcome into HTTP.
 */
import type { ProviderConfig } from '../../config.js';
import { buildTransactionPath } from '../../core/index.js';
import type { ProviderResponse } from '../../http.js';
import { respondToClient } from '../../pages/authorization-response.js';
import { renderAuthorizationErrorPage } from '../../pages/errors.js';
import { redirectWithCookies } from '../../pages/respond.js';
import type { ScreenInput, ScreenRoute } from '../../pages/screen.js';
import { toResponse } from '../handler.js';
import type { AuthorizationOutcome } from './outcome.js';
import { processAuthorizationRequest } from './pipeline.js';

// OIDC Core 1.0 Section 3.1.2.1: Authorization Endpoint must support both GET and POST.
export const authorizeRoute = {
  path: '/authorize',
  handlers: { GET: handleAuthorizationRequest, POST: handleAuthorizationRequest },
} satisfies ScreenRoute;

/**
 * OP の画面（`/login` か `/consent`）の URL を返す。
 *
 * Include the random transaction ID in the URL; the screen requires it to match the cookie.
 *
 * URL はリクエストの URL ではなく `config.issuer` から作る。
 * 実行環境によってはリクエストの URL を `Host` ヘッダーから求めるので、リクエストの URL から作ると、送信者がリダイレクト先のオリジンを選べてしまう（RFC 9700 §2.1 は、信頼できる URI にだけリダイレクトするよう求めている）。
 * OP 自身を指す URL は、公開している `issuer` を基準にする（OIDC Discovery 1.0 §3）。
 * 画面のパスは絶対パスなので、`issuer` がパスを含んでいても、使うのはそのオリジンだけである。
 * そのため、生成されたルートは、オリジンの下のパスに組み込む構成に対応していない。
 */
function screenUrl(config: ProviderConfig, path: '/login' | '/consent', transactionId: string): string {
  return new URL(buildTransactionPath(path, transactionId), config.issuer).toString();
}

/**
 * パイプラインの結果を HTTP レスポンスにして返す。
 *
 * 結果の種類（`outcome.kind`）ごとに、次のように応答する。
 * - `bad_request`: 400 の JSON で OAuth のエラーレスポンスを返す。
 * - `authorization_response`: 認可レスポンスでクライアントに応答する（302 のリダイレクトか、`form_post` のフォーム）。結果に Cookie があれば付ける。
 * - `login` と `consent`: 結果に入っているトランザクションの Cookie を付けて、ログイン画面か同意画面へ 302 でリダイレクトする。
 * - `error`: `Accept` ヘッダーが `application/json` を含めば 400 の JSON で、そうでなければ OP のエラー画面（400 の HTML）で応答する。
 * - `response`: `steps.config.ts` の関数が返した応答を、そのまま返す。
 * - それ以外（`server_error`）: 500 の JSON で `server_error` を返す。
 */
async function respond({ request, deps, views }: ScreenInput, outcome: AuthorizationOutcome): Promise<ProviderResponse> {
  if (outcome.kind === 'bad_request') {
    // リクエストの形式の誤り（`POST` の `Content-Type` の誤り、パラメータの重複、`client_id` の欠落）には、400 の JSON で OAuth のエラーレスポンスを返す。
    // まだトランザクションが無く、画面に表示するものが無いためである。
    return toResponse({ status: 400, body: { error: outcome.error, error_description: outcome.errorDescription } });
  }
  if (outcome.kind === 'authorization_response') {
    // 認可コードかリダイレクトできるエラーを、リクエストが求めたレスポンスモードでクライアントへ返す。
    // 機能が成功の認可レスポンスに足した Cookie（Session Management のブラウザ状態など）も付ける。
    return respondToClient(views, outcome.response, outcome.cookies);
  }
  if (outcome.kind === 'response') return toResponse(outcome.response);
  if (outcome.kind === 'login') {
    return redirectWithCookies(screenUrl(deps.config, '/login', outcome.transactionId), outcome.cookies);
  }
  if (outcome.kind === 'consent') {
    return redirectWithCookies(screenUrl(deps.config, '/consent', outcome.transactionId), outcome.cookies);
  }
  if (outcome.kind === 'error') {
    // リダイレクトできないエラー（未知の `client_id`、登録されていない `redirect_uri`、フラグメントを含む `redirect_uri`、対応するリクエストが見つからない `request_uri`）は、クライアントへ返さず OP で応答する（OIDC Core 1.0 §3.1.2.2）。
    // `Accept` ヘッダーで JSON を求めるプログラムの呼び出し元には 400 の JSON で OAuth のエラーレスポンスを返し、ブラウザには OP のエラー画面を返す。
    // OIDF の適合性テストの `oidcc-ensure-registered-redirect-uri` は、このエラー画面のスクリーンショットを撮る。
    const acceptsJson = (request.headers.accept ?? '').includes('application/json');
    if (acceptsJson) {
      return toResponse({ status: 400, body: { error: outcome.error, error_description: outcome.errorDescription } });
    }
    return renderAuthorizationErrorPage(views, outcome);
  }
  return toResponse({ status: 500, body: { error: 'server_error' } });
}

/** 認可リクエストを処理し、結果を HTTP レスポンスにして返す。 */
async function handleAuthorizationRequest(input: ScreenInput): Promise<ProviderResponse> {
  return respond(input, await processAuthorizationRequest(input.deps, input.request, input.edge));
}
