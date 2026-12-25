import {
  type SigningKey,
  buildIdTokenPayload,
  computeAtHash,
  generateIdToken,
  type ValidatedTokenRequest,
} from '../../../core/index.js';
import { step } from '../../step.js';
import type { ProviderDependencies } from '../../../dependencies.js';
import { idTokenSidOf } from '../../../logged-in-clients.js';

export const meta = step({
  id: 'issue-id-token',
  endpoint: 'token',
  kind: 'issue',
  label: 'ID トークンを発行する',
  spec: 'OIDC Core 1.0 §3.1.3.6 / §12.1',
  function: 'issueIdToken',
  consumes: ['idTokenSigningKey', 'accessToken', 'subject', 'authTime', 'nonce', 'validatedRequest', 'issuedAt', 'acr', 'amr'],
  produces: ['idToken'],
  removable: true,
  fallback: true,
});

/**
 * `openid` スコープがあれば ID トークンを発行して返す。
 *
 * スコープに `openid` がなければ、ID トークンを発行せずに `undefined` を返す。
 * `at_hash` には同じレスポンスで返すアクセストークンのハッシュの左半分を入れ、ID トークンをそのアクセストークンに結び付ける（OIDC Core 1.0 §3.1.3.6）。
 * `acr` と `amr` には `resolveTokenAcrAmr()` が決めた値を入れ、リフレッシュでは最初の認証のときの値を引き継ぐ（OIDC Core 1.0 §12.1）。
 * 機能のどれかがブラウザのセッションをクライアントに示すとき（`idTokenSidOf()`）は、認可コードかオンラインのリフレッシュトークンが持つセッション ID から計算した `sid` を入れる。
 * `offline_access` のリフレッシュトークンはセッション ID を持たないので、その ID トークンには `sid` を入れない。
 *
 * @spec OIDC Core 1.0 §3.1.3.6
 * @spec OIDC Core 1.0 §12.1
 * @spec OIDC Front-Channel Logout 1.0 §3
 * @spec OIDC Back-Channel Logout 1.0 §2.1
 */
export async function issueIdToken(
  deps: Pick<ProviderDependencies, 'config'>,
  input: {
    idTokenSigningKey: SigningKey;
    accessToken: string;
    subject: string;
    authTime: number | undefined;
    nonce: string | undefined;
    validatedRequest: ValidatedTokenRequest;
    issuedAt: number;
    acr: string | undefined;
    amr: string[] | undefined;
  },
): Promise<string | undefined> {
  const { idTokenSigningKey, accessToken, subject, authTime, nonce, validatedRequest, issuedAt, acr, amr } = input;
  const config = deps.config;

  // ID トークンは、スコープに `openid` があるときだけ発行する。
  // `refresh_token` グラントでも ID トークンを返してよく（MAY）、返すときは最初の認証と同じ `auth_time`、`acr`、`amr` で発行し直す（OIDC Core 1.0 §12、§12.1）。
  // リフレッシュでは `nonce` が `undefined` になる。
  // OIDC Core 1.0 §12.2 が、発行し直す ID トークンに残すクレームに `nonce` を挙げていないためである。
  if (!validatedRequest.scope.includes('openid')) {
    return undefined;
  }

  // このアクセストークンのハッシュの左半分から `at_hash` を求め、ID トークンをアクセストークンに結び付ける（OIDC Core 1.0 §3.1.3.6）。
  // ハッシュ関数は、ID トークンの署名鍵の `alg` に合わせる。
  const atHash = await computeAtHash(accessToken, idTokenSigningKey.privateKey);

  const idTokenPayload = buildIdTokenPayload({
    issuer: config.issuer,
    subject,
    clientId: validatedRequest.clientId,
    scope: validatedRequest.scope,
    expiresIn: config.idTokenExpiresIn,
    issuedAt,
    atHash,
    nonce,
    authTime,
    acr,
    amr,
  });

  // ログアウトの機能のどれかが有効なら、ブラウザのセッションを示す `sid` を入れる（Front-Channel Logout 1.0 §3、Back-Channel Logout 1.0 §2.1）。
  // セッション ID を持つのは、認可コードと、オンラインのリフレッシュトークンである。
  // `offline_access` のリフレッシュトークンはセッションに結び付かず、セッション ID を持たないので、`sid` を入れない。
  // `sid` は OP が決める値なので、この後で独自のクレームを加えるときは `sid` を上書きしない。
  const sid = await idTokenSidOf(validatedRequest.sessionId);
  if (sid !== undefined) idTokenPayload.sid = sid;

  // ID トークンに独自のクレームを加えるときは、署名する前のここでペイロードに加える（例: `idTokenPayload.tenant_id = await lookupTenant(subject);`）。

  return generateIdToken({
    payload: idTokenPayload,
    privateKey: idTokenSigningKey.privateKey,
    keyId: idTokenSigningKey.keyId,
  });
}
