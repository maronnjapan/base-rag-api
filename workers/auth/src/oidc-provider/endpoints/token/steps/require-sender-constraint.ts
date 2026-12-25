import { TokenError, TokenErrorCode } from '../../../core/index.js';
import type { TokenBinding } from '../../../token-binding.js';
import { step } from '../../step.js';
import type { ProviderDependencies } from '../../../dependencies.js';

export const meta = step({
  id: 'require-sender-constraint',
  endpoint: 'token',
  kind: 'validate',
  label: '送信者制約のないトークンの発行を断る',
  spec: 'FAPI 2.0 Security Profile §5.3.2.1 / RFC 6749 §5.2',
  function: 'requireSenderConstraint',
  consumes: ['certificateTokenBinding', 'dpopTokenBinding'],
  optional: ['certificateTokenBinding', 'dpopTokenBinding'],
  produces: ['tokenBinding'],
  // The block does nothing while the setting is off, so there is no reason to
  // leave it out; without it the setting would not hold at the token endpoint.
  removable: false,
  // After every block that decides the binding, before every grant that
  // issues an access token it can bind. The ID-JAG issuance issues no access
  // token, so --flow may move it before this step. The two blocks of
  // wag-draft-02 answer before this step with a token that is always a Bearer
  // token, so the redemption of that feature reads the same setting itself.
  after: ['authenticate-client', 'bind-client-certificate', 'verify-dpop-proof'],
  before: [
    'dispatch-client-credentials',
    'dispatch-id-jag-redemption',
    'dispatch-token-exchange',
    'dispatch-device-code',
    'dispatch-ciba',
    'validate-grant-type',
  ],
});

/**
 * 送信者制約のないアクセストークンを発行しない設定のときに、束縛の決まらなかったトークンリクエストを拒否し、拒否しなければ、受け取った束縛をそのまま返す。
 *
 * 受け取る `tokenBinding` は、束縛の方法を持つ機能のブロックが決めた値のうち、トークンエンドポイントが先のものを選んだ値である（どのブロックも決めなければ `undefined`）。
 * 返した値を、トークンエンドポイントは、発行するトークンを束縛する値として、後のステップへ渡す。
 *
 * 設定の `requireSenderConstrainedAccessTokens` が `false`（既定）のときは、何も確かめない。束縛の無いリクエストには `undefined` を返し、`Bearer` のトークンを発行する。
 * `true` のときは、発行するトークンを束縛する値を、どの機能のブロックも決めなかったリクエストを拒否する。
 * 束縛を決めるのは、クライアント証明書に束縛する mtls の機能と、DPoP の鍵に束縛する dpop の機能である。
 * どちらの機能も持たない OP では、`tokenBinding` はいつも `undefined` なので、設定を `true` にするとトークンを発行できない。
 *
 * 束縛を受け取るどのグラントよりも前に呼ぶので、機能が応答するグラント（client_credentials、トークン交換、デバイスコード、CIBA など）にも効く。
 * `wag-draft-02` の機能の二つのブロックだけは、このステップより前で応答する。発行するトークンがいつも束縛の無い `Bearer` なので、その機能の引き換え（`redeemPresentedWagDraft02()`）が同じ設定を読み、`true` のときは拒否する。
 * 既定の並びでは ID-JAG の発行（アクセストークンを発行しないグラント）よりも前にあるので、束縛の無いそのリクエストも拒否する。
 * 設定が縛るのは発行だけで、設定を `true` にする前に発行した束縛の無いアクセストークンは、期限が切れるまで使える。
 *
 * @spec FAPI 2.0 Security Profile §5.3.2.1
 * @spec RFC 6749 §5.2
 * @throws {TokenError} `invalid_request`: 設定が `true` で、束縛が決まらなかったとき
 */
export function requireSenderConstraint(
  deps: Pick<ProviderDependencies, 'config'>,
  tokenBinding: TokenBinding | undefined,
): TokenBinding | undefined {
  if (deps.config.requireSenderConstrainedAccessTokens && tokenBinding === undefined) {
    throw new TokenError(
      TokenErrorCode.InvalidRequest,
      'This authorization server issues only sender-constrained access tokens: send a DPoP proof or use a client certificate',
    );
  }
  return tokenBinding;
}
