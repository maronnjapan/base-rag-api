import type { LoginOutcome, LoginPreparation, LoginRequestInput, LoginSubmission } from './screen.js';
import { authenticateEndUser } from './steps/authenticate-user.js';
import { describeLoginScreen } from './steps/describe-login-screen.js';
import { discardSessionForFreshLogin } from './steps/discard-session-for-fresh-login.js';
import { establishBrowserSession } from './steps/establish-session.js';
import { handOffToConsent } from './steps/hand-off-to-consent.js';
import { loadTransaction } from './steps/load-transaction.js';
import { recordLoginFailure } from './steps/record-login-failure.js';
import { rejectCrossOriginFormPost } from './steps/reject-cross-origin-post.js';
import { validateLoginCsrfToken } from './steps/validate-csrf-token.js';
import type { ProviderDependencies } from '../handler.js';

/**
 * Login step (API layer: logic only).
 *
 * Everything the login screen has to decide is a step (steps/), one box of
 * `maronn-oidc graph --detail steps --endpoint login`: finding the
 * transaction through the transaction cookie (loadTransaction), the
 * csrf_token check (validateLoginCsrfToken), the credential check
 * (authenticateEndUser), the lockout (recordLoginFailure), the OP session
 * cookie (establishBrowserSession) and the hand-off to the consent step
 * (handOffToConsent). None of them builds an answer — each returns an
 * outcome, and the routing layer turns that outcome into a screen or a
 * redirect.
 * prepareLogin() (GET) and submitLogin() (POST) run them in the order the
 * screen needs, so the UI can be changed without touching this file.
 */

/**
 * トランザクションを読み込み、ログイン画面の内容を返す。
 *
 * ログイン画面を返すハンドラーが呼ぶ。
 * 依存（`deps`）と、リクエストから取り出した値（`input`、request.ts の `loginRequestOf()`）だけを受け取る。
 * トランザクションは、ブラウザの Cookie が指すものを読み込む。
 * ログイン画面の内容は、`csrf_token`、`login_hint`、機能が加えるほかのログイン方法の表示である。
 * トランザクションを読み込めないときは、代わりに表示するエラー（`kind: 'error'`）を返す。
 */
export async function prepareLogin(
  deps: ProviderDependencies,
  input: LoginRequestInput,
): Promise<LoginPreparation> {
  // [load-transaction] Cookie が指すトランザクションを読み込む
  const loaded = await loadTransaction(deps, input);
  if ('kind' in loaded) return loaded;
  const { transactionId, transaction } = loaded;

  // [describe-login-screen] ログイン画面の表示内容を組み立てる — OIDC Core 1.0 §3.1.2.1 (login_hint)
  const screen = await describeLoginScreen(deps, transactionId, transaction);

  return screen;
}

/**
 * 認証情報を確かめ、合えば OP のセッションを確立する。
 *
 * ログインフォームの送信を受けるハンドラーが呼ぶ。
 * 依存（`deps`）と、リクエストから取り出した値（`input`、request.ts の `loginSubmissionOf()`）だけを受け取る。
 * 認証に成功すると、OP のセッションを確立し、セッションの Cookie を含む `authenticated` を返す。
 * 認証情報が誤っていれば失敗を数え、試行回数が残っていれば再表示するフォームの内容と残りの回数を含む `invalid_credentials` を、使い切っていれば `locked_out` を返す。
 * フォームが別オリジンから送られたとき、トランザクションが見つからないとき、`csrf_token` が一致しないときは、エラー（`kind: 'error'`）を返す。
 *
 * ステップの順は画面に合わせて固定してある（`maronn-oidc graph --detail steps --endpoint login` で確かめられる）。
 */
export async function submitLogin(deps: ProviderDependencies, input: LoginSubmission): Promise<LoginOutcome> {
  const { csrfToken, username, password } = input;

  // [reject-cross-origin-post] 別オリジンからのフォーム POST を拒否する
  // 最初に、フォームの送信元を、ブラウザ自身が付けるヘッダーで確かめる（cookies.ts の `isSameOriginFormPost()`）。
  // この確認は Cookie にも `csrf_token` にも依存しないので、両方を仕込まれていても偽造された POST を止められる。
  const sameOriginError = rejectCrossOriginFormPost(deps, input);
  if (sameOriginError) return sameOriginError;

  // [load-transaction] Cookie が指すトランザクションを読み込む
  const loaded = await loadTransaction(deps, input, [input.transactionId]);
  if ('kind' in loaded) return loaded;
  const { transactionId, transaction } = loaded;

  // [validate-csrf-token] csrf_token をトランザクションと照合する
  // 一致すれば、このトランザクションのために OP が描画したフォームから送られたと分かる。
  const csrfError = validateLoginCsrfToken(transaction, csrfToken);
  if (csrfError) return csrfError;

  // [authenticate-user] 認証情報を確かめる
  const user = await authenticateEndUser(deps, username, password);
  if (!user) {
    // [record-login-failure] 失敗した試行を数える（ロックアウト）
    // 試行回数を使い切ったときはトランザクションを削除して `locked_out` を返し、残っているときは残りの回数を添えてフォームを再表示する。
    const failure = await recordLoginFailure(deps, transactionId, transaction);

    if (failure.canRetry) {
      // [describe-login-screen] ログイン画面の表示内容を組み立てる — OIDC Core 1.0 §3.1.2.1 (login_hint)
      const screen = await describeLoginScreen(deps, transactionId, transaction);

      return { kind: 'invalid_credentials', screen, remainingAttempts: failure.remainingAttempts };
    }
    return { kind: 'locked_out' };
  }

  // [discard-session-for-fresh-login] prompt=login: 既存のセッションを破棄する — OIDC Core 1.0 §3.1.2.1
  await discardSessionForFreshLogin(deps, input, transactionId, transaction);

  // [establish-session] ブラウザに OP のセッションを確立する — OIDC Core 1.0 §3.1.2.3
  const { sessionId, authTime } = await establishBrowserSession(deps, user.sub);

  // [hand-off-to-consent] 認証したサブジェクトを同意のために保存する
  const outcome = await handOffToConsent(deps, transactionId, user.sub, sessionId, authTime);

  return outcome;
}
