/** @jsxImportSource hono/jsx */
import { buildTransactionPath } from './oidc-provider/core/index.js'
import { ClientSummary, clientDisplayName, CredentialFields, FormError, Layout, type LoginPageParams } from './oidc-provider/views.js'
import { TURNSTILE_ACTION } from './login-protection.ts'

/**
 * ログイン画面。OP の既定の画面に、Turnstile のウィジェットを足したものである。
 *
 * フォームの宛先、`transaction_id`、`csrf_token` は、既定の画面と同じにする。OP がこの 3 つを確かめるためである。
 * `siteKey` が空のとき（手元の開発とテスト）は、ウィジェットを出さない。
 * 文言を変えるときは、同意画面とエラー画面（OP の `views` オプション）もあわせて変える。
 */
export function loginPageOf(siteKey: string) {
  return function LoginPage(params: LoginPageParams) {
    return (
      <Layout title="Login">
        <h1>Login</h1>
        <ClientSummary client={params.client}>
          Sign in to continue to <strong>{clientDisplayName(params.client)}</strong>.
        </ClientSummary>
        <FormError error={params.error} remainingAttempts={params.remainingAttempts} />
        <form method="post" action={buildTransactionPath('/login', params.transactionId)}>
          <input type="hidden" name="transaction_id" value={params.transactionId} />
          <input type="hidden" name="csrf_token" value={params.csrfToken} />
          <CredentialFields username={params.loginHint ?? ''} />
          {siteKey ? <div class="cf-turnstile" data-sitekey={siteKey} data-action={TURNSTILE_ACTION}></div> : null}
          <button type="submit">Login</button>
        </form>
        {siteKey ? <script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script> : null}
        {(params.loginMethods ?? []).map(method => (
          <>
            <hr />
            {method}
          </>
        ))}
      </Layout>
    )
  }
}
