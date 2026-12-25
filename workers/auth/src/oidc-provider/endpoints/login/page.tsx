/** @jsxImportSource hono/jsx */
/**
 * Render and submit the login form, preserving the transaction ID in the URL
 * and hidden field. The pipeline checks both against the browser's cookie and
 * validates csrf_token before authenticating. Customize the loginPage view to
 * change the screen while preserving these fields.
 */
import type { ProviderConfig } from '../../config.js';
import { buildTransactionPath } from '../../core/index.js';
import { features } from '../../features/enabled.js';
import { loginMethodViewsOf } from '../../features/feature.js';
import type { ProviderResponse } from '../../http.js';
import { renderErrorPage } from '../../pages/errors.js';
import { redirectWithCookies } from '../../pages/respond.js';
import type { ScreenInput, ScreenRoute } from '../../pages/screen.js';
import { renderView, type LoginPageParams, type ViewResult, type Views } from '../../views.js';
import { toResponse } from '../handler.js';
import type { LoginMethodDisplay } from './login-method.js';
import { prepareLogin, submitLogin } from './pipeline.js';
import { loginRequestOf, loginSubmissionOf } from './request.js';
import type { LoginScreen } from './screen.js';

export const loginRoute = {
  path: '/login',
  handlers: { GET: showLogin, POST: signIn },
} satisfies ScreenRoute;

/**
 * ログイン画面を描画し、HTML で応答する。
 *
 * ログイン画面の見た目を変えるときは、この関数だけを変えればよい（ビューを差し替える、別の手段で描画した HTML を返す、独自の UI へリダイレクトする）。
 *
 * `renderView()` は、ヘッダーで別の指定をしない限り `Cache-Control: no-store` を付ける。
 * Cached forms could disclose a transaction’s csrf_token or login_hint to another browser or later flow.
 * 独自の応答を返すときも、このヘッダーを付ける。
 */
export function renderLoginPage(views: Views, params: LoginPageParams): Promise<ProviderResponse> {
  return renderView(<views.loginPage {...params} />);
}

/**
 * ログイン画面の内容を、ビューのパラメータに変えて返す。
 *
 * ログインのビューに既定より多くの値が必要なときは、ここに加える。
 * 機能が加えるログイン方法は、ここで描画する（`renderLoginMethods()`）。
 */
function loginPageParams(views: Views, screen: LoginScreen): LoginPageParams {
  return {
    transactionId: screen.transactionId,
    csrfToken: screen.csrfToken,
    // ビューがログインフォームにあらかじめ入れる `login_hint` を渡す（OIDC Core 1.0 §3.1.2.1 では RECOMMENDED）。
    loginHint: screen.loginHint,
    // 認可を求めるクライアントの名前、ロゴ、ポリシーと利用規約のリンクを渡す（OIDC Dynamic Client Registration 1.0 §2）。
    client: screen.client,
    // 機能が加える、ほかのログイン方法（Google でのログインなど）の表示を渡す。
    loginMethods: renderLoginMethods(views, screen.loginMethods),
  };
}

/**
 * 機能が加えるログイン方法の値を、ログイン画面に置く表示に描画して返す。
 *
 * 値は `id` が同じ描画（features/feature.ts の `loginMethodViews`）に渡す。
 * 描画のないログイン方法は表示しない。
 */
function renderLoginMethods(views: Views, loginMethods: LoginMethodDisplay[]): ViewResult[] {
  const methodViews = loginMethodViewsOf(features);
  return loginMethods.flatMap(({ id, display }) =>
    methodViews.filter((view) => view.id === id).map((view) => view.render(views, display)),
  );
}

/**
 * ログイン後に移る同意画面の URL を返す。
 *
 * The consent URL carries the same transaction ID as the browser cookie.
 * URL は、リクエストの URL ではなく設定の `issuer` をもとに作る。
 * 実行環境によってはリクエストの URL を `Host` ヘッダーから作るので、リクエストの URL を使うと、送信者がリダイレクト先のオリジンを選べてしまうためである。
 *
 * @spec OIDC Discovery 1.0 §3
 * @spec RFC 9700 §2.1
 */
export function consentScreenUrl(config: ProviderConfig, transactionId: string): string {
  return new URL(buildTransactionPath('/consent', transactionId), config.issuer).toString();
}

/** ブラウザの Cookie と URL が指すトランザクションのログイン画面を返す（`GET /login`）。 */
async function showLogin({ request, deps, views }: ScreenInput): Promise<ProviderResponse> {
  const screen = await prepareLogin(deps, loginRequestOf(request));
  if (screen.kind === 'error') return renderErrorPage(views, screen);
  if (screen.kind === 'response') return toResponse(screen.response);
  return renderLoginPage(views, loginPageParams(views, screen));
}

/** 送られたログインフォームで認証し、次の画面で応答する（`POST /login`）。 */
async function signIn({ request, deps, views }: ScreenInput): Promise<ProviderResponse> {
  const outcome = await submitLogin(deps, await loginSubmissionOf(request));

  if (outcome.kind === 'error') return renderErrorPage(views, outcome);
  if (outcome.kind === 'response') return toResponse(outcome.response);
  if (outcome.kind === 'locked_out') {
    return renderErrorPage(views, {
      error: 'Too many login attempts',
      statusCode: 429,
    });
  }
  if (outcome.kind === 'invalid_credentials') {
    // The same form again, with the failure shown.
    return renderLoginPage(views, {
      ...loginPageParams(views, outcome.screen),
      error: 'Invalid credentials',
      remainingAttempts: outcome.remainingAttempts,
    });
  }
  // Signed in: set the OP session cookie and continue to the consent step.
  return redirectWithCookies(consentScreenUrl(deps.config, outcome.transactionId), outcome.cookies);
}
