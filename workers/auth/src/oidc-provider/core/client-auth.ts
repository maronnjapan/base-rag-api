/**
 * クライアント認証
 * OAuth 2.1 Section 2.3 / OIDC Core 1.0 Section 9
 *
 * Token Endpoint で受け付けるクライアント認証方式:
 * - client_secret_basic: Authorization: Basic base64(clientId:clientSecret)
 * - client_secret_post:  リクエストボディの client_id + client_secret
 * - private_key_jwt:     リクエストボディの client_assertion_type + client_assertion（OIDC Core 1.0 §9 / RFC 7523 §2.2）。
 *                        アサーションの検証は client-assertion.ts の関数が受け持つ
 * - tls_client_auth / self_signed_tls_client_auth:
 *                        TLS のクライアント証明書（RFC 8705 §2）。証明書の受け取りと照合は呼び出し側が受け持ち、
 *                        このモジュールは照合の結果（{@link MutualTlsClientAuthentication}）だけを受け取る
 *
 * OAuth 2.1 Section 2.3: 1リクエストにつき1つの認証方式のみ使用しなければならない。
 */

import { CLIENT_ASSERTION_TYPE_JWT_BEARER, decodeClientAssertion } from './client-assertion.js';
import { sha256, timingSafeEqual } from './crypto-utils.js';
import { TokenError, TokenErrorCode } from './token-error.js';
import type { ClientAuthMethod, MutualTlsClientAuthMethod, TokenClientInfo } from './token-request.js';

/**
 * クライアント認証コンテキスト
 */
export interface ClientAuthContext {
  /** リクエストボディのパラメータ（application/x-www-form-urlencoded） */
  params: Record<string, string | undefined>;
  /** Authorization ヘッダーの値（無ければ空文字） */
  authorizationHeader: string;
  /**
   * 呼び出し側が、リクエストの TLS のクライアント証明書でクライアントを認証した結果（RFC 8705 §2）。
   * 証明書で認証していないリクエストでは省略する。
   */
  mutualTls?: MutualTlsClientAuthentication | undefined;
}

/**
 * TLS のクライアント証明書で認証を済ませたクライアント（RFC 8705 §2）。
 *
 * 呼び出し側が、リクエストの証明書を `clientId` のクライアントの登録と照合し、一致したときだけ作る。
 * core は証明書を見ないので、この値があることを、そのクライアントが `method` の方式で認証された証拠として扱う。
 * 照合していない値や、リクエストから読んだだけの値を入れてはならない。
 */
export interface MutualTlsClientAuthentication {
  /** 証明書で認証したクライアントの `client_id` */
  clientId: string;
  /** 照合に使った認証方式 */
  method: MutualTlsClientAuthMethod;
}

/** TLS のクライアント証明書で認証する方式（RFC 8705 §2）の一覧。 */
const MUTUAL_TLS_CLIENT_AUTH_METHODS: readonly ClientAuthMethod[] = ['tls_client_auth', 'self_signed_tls_client_auth'];

/**
 * 認証方式が、TLS のクライアント証明書で認証する方式なら true を返す。
 *
 * `tls_client_auth` と `self_signed_tls_client_auth` に true を返す。
 *
 * @spec RFC 8705 §2
 */
export function isMutualTlsClientAuthMethod(method: ClientAuthMethod): method is MutualTlsClientAuthMethod {
  return MUTUAL_TLS_CLIENT_AUTH_METHODS.includes(method);
}

/**
 * `+` を空白に戻し、パーセント符号化を復号して返す。
 *
 * `Basic` 認証で送るクライアント ID とシークレットは、`application/x-www-form-urlencoded` の形式で符号化されている（RFC 6749 §2.3.1）。
 * この形式では、`+` が空白を表し、`%XX` の並びがパーセント符号化された文字を表す。
 * 不正な `%` の並び（`%ZZ` など）があると、`decodeURIComponent()` が投げる `URIError` をそのまま投げる。
 *
 * @spec RFC 6749 §2.3.1
 */
function formUrlDecode(value: string): string {
  return decodeURIComponent(value.replace(/\+/g, '%20'));
}

/**
 * スキームが一致すれば、ヘッダー値の認証情報部分を返す。
 *
 * `Authorization` ヘッダーの値を最初の半角空白で分け、前半（スキーム名）と `scheme` をどちらも小文字にしてから比べる。
 * HTTP の認証スキームは大文字と小文字を区別しないためである。
 * 後半の認証情報（base64 の値やトークンの値）は変換せずに返す。
 * 空白を含まない値と、スキームが一致しない値には `null` を返す。
 *
 * @spec RFC 7235 §2.1
 */
function matchAuthScheme(
  authHeader: string,
  scheme: string,
): string | null {
  const spaceIndex = authHeader.indexOf(' ');
  if (spaceIndex === -1) {
    return null;
  }
  const headerScheme = authHeader.slice(0, spaceIndex).toLowerCase();
  if (headerScheme !== scheme.toLowerCase()) {
    return null;
  }
  return authHeader.slice(spaceIndex + 1);
}

/**
 * 認証スキームが `scheme` と一致すれば true を返す。
 *
 * 認証スキームは `Authorization` ヘッダーの値の最初の半角空白より前の部分で、大文字と小文字を区別せずに比べる。
 * 空白を含まない値（`Basic` だけの値や空文字列）には false を返す。
 * スキームより後ろの認証情報は確かめないので、`Basic ` のように認証情報が空でも true を返す。
 *
 * @spec RFC 7235 §2.1
 */
function hasAuthScheme(authHeader: string, scheme: string): boolean {
  return matchAuthScheme(authHeader, scheme) !== null;
}

/**
 * `Basic` 認証のクライアント ID とシークレットを返す。
 *
 * `Authorization` ヘッダーの値のスキームが `Basic` なら、残りを base64 として復号し、UTF-8 の文字列として読む。
 * その文字列を最初の `:` で分け、前をクライアント ID、後ろをシークレットとして、それぞれを `application/x-www-form-urlencoded` の形式として復号する（RFC 6749 §2.3.1）。
 * スキームが `Basic` でない値、base64 として復号できない値、`:` を含まない値、不正な `%` の並びを含む値には `null` を返す。
 *
 * @spec RFC 6749 §2.3.1
 */
export function parseBasicClientCredentials(
  authHeader: string,
): { clientId: string; clientSecret: string } | null {
  const base64Credentials = matchAuthScheme(authHeader, 'Basic');
  if (base64Credentials === null) {
    return null;
  }
  let decoded: string;
  try {
    const binary = atob(base64Credentials);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    decoded = new TextDecoder().decode(bytes);
  } catch {
    return null;
  }

  const separatorIndex = decoded.indexOf(':');
  if (separatorIndex === -1) {
    return null;
  }

  // `:` で分けてから、クライアント ID とシークレットをそれぞれ復号する（RFC 6749 §2.3.1）。
  // 先に復号すると、符号化された `:`（`%3A`）と区切りの `:` を区別できなくなる。
  try {
    return {
      clientId: formUrlDecode(decoded.slice(0, separatorIndex)),
      clientSecret: formUrlDecode(decoded.slice(separatorIndex + 1)),
    };
  } catch {
    return null;
  }
}

/**
 * リクエストが提示したクライアント資格情報。
 *
 * `method` は「実際に使われた認証方式」であり、クライアントに登録された方式
 * （`tokenEndpointAuthMethods`）ではない。使われた方式が登録された方式のどれかであることは
 * {@link validateClientAuthMethod} が検証する。
 */
export interface PresentedClientCredentials {
  clientId: string;
  /** 提示された client_secret。public client（method='none'）では undefined */
  clientSecret?: string;
  /**
   * 提示されたクライアントアサーション（`client_assertion`、method='private_key_jwt' のときだけ）。
   * 署名とクレームはまだ検証していない（client-assertion.ts の関数で検証する）。
   */
  clientAssertion?: string;
  /** 実際に使われた認証方式 */
  method: ClientAuthMethod;
}

/**
 * リクエストから認証情報と認証方式を取り出して返す。
 *
 * 返す認証方式は実際に使われた方式で、次のように決める。
 * - ボディに `client_assertion_type` と `client_assertion` があれば `private_key_jwt`（OIDC Core 1.0 §9）
 * - `Authorization: Basic` ヘッダーがあれば `client_secret_basic`
 * - ボディに `client_id` と `client_secret` があれば `client_secret_post`
 * - ボディに `client_id` だけがあり、`context.mutualTls` がその `client_id` のクライアントを証明書で認証していれば、その方式（`tls_client_auth` か `self_signed_tls_client_auth`、RFC 8705 §2）
 * - ボディに `client_id` だけがあれば `none`（パブリッククライアントが自分を示す場合）
 *
 * `context.mutualTls` は、呼び出し側が証明書を照合した結果である（{@link MutualTlsClientAuthentication}）。
 * ほかの認証情報（クライアントアサーション、`Basic` ヘッダー、`client_secret`）を送ったリクエストでは、その認証情報の方式を返し、`mutualTls` は使わない。
 * `mutualTls` の `clientId` がボディの `client_id` と違うときも使わない（{@link selectMutualTlsClientAuthMethod}）。
 *
 * 1 つのリクエストで使える認証方式は 1 つだけなので、`Basic` ヘッダーとボディの `client_secret` を両方送ったリクエストは拒否する（OAuth 2.1 §2.3）。
 * クライアントアサーションと `Basic` ヘッダーか `client_secret` を一緒に送ったリクエストも、同じ理由で拒否する。
 * `private_key_jwt` では `client_id` を省略でき、そのときはアサーションの `sub` をクライアント ID とする（RFC 7521 §4.2）。
 * アサーションの署名とクレームはここでは確かめない（`sub` が `client_id` と一致することも含め、client-assertion.ts の関数が確かめる）。
 * ボディの `client_id` はクライアントを示す識別子で認証方式ではないので、`Basic` ヘッダーと一緒に送られても受け付ける。
 * その場合は、`Basic` ヘッダーのクライアント ID と一致することを確かめる。
 *
 * 空文字列の `client_secret` は、送られなかったものとして扱う（RFC 6749 §3.2）。
 * クライアント ID は、認証しないクライアントも送らなければならない（RFC 6749 §4.1.3）。
 *
 * @spec OAuth 2.1 §2.3
 * @spec OIDC Core 1.0 §9
 * @spec RFC 7521 §4.2
 * @spec RFC 8705 §2
 * @throws {TokenError} `invalid_request`: `Basic` ヘッダーとボディの `client_secret` を両方送ったとき、ボディの `client_id` が `Basic` ヘッダーのクライアント ID と違うとき、クライアントアサーションをほかの認証方式と一緒に送ったとき、`client_assertion_type` と `client_assertion` の一方だけを送ったとき
 * @throws {TokenError} `invalid_client`: `Basic` ヘッダーの値を読み取れないとき、クライアント ID がないとき、`client_assertion_type` が JWT bearer でないとき、`client_id` のないリクエストのアサーションを読めないとき
 */
export function extractClientCredentials(
  context: ClientAuthContext,
): PresentedClientCredentials {
  const { params, authorizationHeader } = context;

  // クライアントアサーションがあれば、`private_key_jwt` として読む（OIDC Core 1.0 §9、RFC 7521 §4.2）。
  const clientAssertion = extractClientAssertion(params);
  if (clientAssertion !== undefined) {
    // ほかの認証方式と一緒に送ったリクエストを `invalid_request` で拒否する（OAuth 2.1 §2.3）。
    validateClientAssertionNotCombined(
      hasAuthScheme(authorizationHeader, 'Basic'),
      params.client_secret === '' ? undefined : params.client_secret,
    );
    return {
      clientId: resolveClientAssertionClientId(params.client_id, clientAssertion),
      clientAssertion,
      method: 'private_key_jwt',
    };
  }

  // 空文字列の `client_secret` を、送られなかったもの（`undefined`）に置き換える。
  // 値のないパラメータは、リクエストから省かれたものとして扱わなければならない（RFC 6749 §3.2 の MUST）。
  // ここで一度置き換えるので、複数方式の判定、認証方式の判定、後の検証で空文字列の扱いが食い違わない。
  const postSecret =
    params.client_secret === '' ? undefined : params.client_secret;

  const hasBasicHeader = hasAuthScheme(authorizationHeader, 'Basic');
  const hasPostCredential =
    params.client_id !== undefined || postSecret !== undefined;

  // `Basic` ヘッダーとボディの `client_secret` を両方送っていれば `invalid_request` を投げる（RFC 6749 §2.3、OAuth 2.1 §2.3）。
  // 1 つのリクエストで複数の認証方式を使ってはならない。
  // ボディの `client_id` だけはクライアントを示す識別子で、認証方式ではない（RFC 6749 §3.2.1）。
  // そのため判定にはボディの `client_secret`（`client_secret_post` の認証情報）の有無だけを使い、多くのクライアントライブラリが送る「`Basic` ヘッダーとボディの `client_id`」の組み合わせは拒否しない。
  // 空の `client_secret` は認証情報を含まないので、もう一つの認証方式には数えない。
  validateSingleClientAuthMethod(hasBasicHeader, postSecret);

  let clientId: string | undefined;
  let clientSecret: string | undefined;

  if (hasBasicHeader) {
    const basic = parseBasicClientCredentials(authorizationHeader);
    if (!basic) {
      throw new TokenError(
        TokenErrorCode.InvalidClient,
        'Invalid Authorization header format',
      );
    }
    // ボディの `client_id` が `Basic` ヘッダーのクライアント ID と違えば `invalid_request` を投げる（RFC 6749 §3.2.1）。
    // `Basic` ヘッダーと一緒に送られた `client_id` は識別子として受け付けるが、食い違いはクライアントの設定の誤りや取り違えとして拒否する。
    validateClientIdConsistency(params.client_id, basic.clientId);
    clientId = basic.clientId;
    clientSecret = basic.clientSecret;
  } else if (hasPostCredential) {
    clientId = params.client_id;
    clientSecret = postSecret;
  }

  // クライアント ID がなければ `invalid_client` を投げる。
  // パブリッククライアントもコンフィデンシャルクライアントもクライアント ID は必須で、認証しないクライアントも `client_id` を送らなければならない（RFC 6749 §4.1.3）。
  const requiredClientId = requireClientId(clientId);

  const method = selectPresentedClientAuthMethod({
    hasBasicHeader,
    hasClientSecret: clientSecret !== undefined,
  });

  // ほかの認証情報を何も送っていないリクエストで、呼び出し側がこのクライアントを証明書で認証していれば、その方式を使われた方式とする（RFC 8705 §2）。
  const mutualTlsMethod = method === 'none' ? selectMutualTlsClientAuthMethod(requiredClientId, context.mutualTls) : undefined;

  return { clientId: requiredClientId, clientSecret, method: mutualTlsMethod ?? method };
}

/**
 * 証明書で認証した結果が `clientId` のクライアントのものなら、その認証方式を返す。
 *
 * `mutualTls` が無いとき、または `mutualTls.clientId` が `clientId` と違うときは `undefined` を返す。
 * 証明書で認証するクライアントは、リクエストに `client_id` を入れて自分を示す（RFC 8705 §2）。
 * 別のクライアントの証明書で認証した結果を、リクエストが示したクライアントの認証に使わないために、二つの `client_id` が同じことを確かめる。
 *
 * @spec RFC 8705 §2
 */
export function selectMutualTlsClientAuthMethod(
  clientId: string,
  mutualTls: MutualTlsClientAuthentication | undefined,
): MutualTlsClientAuthMethod | undefined {
  if (mutualTls === undefined || mutualTls.clientId !== clientId) return undefined;
  return mutualTls.method;
}

/**
 * 使われた認証方式を、クライアントの登録と照合する。
 *
 * 登録された方式（`tokenEndpointAuthMethods`）がなければ、既定の `client_secret_basic` だけが登録されているものとして扱う。
 *
 * 登録が `none`（パブリッククライアント）なら、使われた方式も `none` であること、つまり認証情報を何も提示していないことを求める。
 * 認証情報を提示していれば拒否し、パブリッククライアントをコンフィデンシャルクライアントと取り違えるのを防ぐ。
 *
 * 登録がコンフィデンシャルクライアントの方式なら、`client_secret` の提示を求めたうえで（使われた方式が `private_key_jwt` か、証明書で認証する方式のときは求めない）、使われた方式が登録された方式のどれかであることを確かめる。
 * 登録されていない方式を拒否するのは、認証方式のダウングレードを防ぐためである。
 *
 * 証明書で認証する方式（`tls_client_auth`、`self_signed_tls_client_auth`）だけを登録したクライアントのリクエストは、証明書で認証した結果が無ければ、使われた方式が `none` になり、ここで拒否される。
 * 証明書を照合する呼び出し側を持たない OP でも、そのクライアントは認証されない。
 *
 * @spec OIDC Core 1.0 §9
 * @spec RFC 7591 §2
 * @spec RFC 8705 §2
 * @throws {TokenError} `invalid_client`: 使われた方式が登録されていないとき、またはコンフィデンシャルクライアントが `client_secret` を提示していないとき（`private_key_jwt` と、証明書で認証する方式を除く）
 * @throws {Error} 登録で `none` をほかの方式と並べているとき（{@link selectRegisteredClientAuthMethods}）
 */
export function validateClientAuthMethod(
  client: Pick<TokenClientInfo, 'tokenEndpointAuthMethods'>,
  presented: Pick<PresentedClientCredentials, 'method' | 'clientSecret'>,
): void {
  const registeredMethods = selectRegisteredClientAuthMethods(client);

  // パブリッククライアント（登録した方式が `none`）は、使われた方式が `none` であることだけを確かめて返る（RFC 6749 §2.1、§3.2.1、OAuth 2.1 §2.4）。
  // パブリッククライアントは `client_id` だけで自分を示し、クライアント認証をしない。
  // 認証情報を提示していれば、使われた方式が `none` と一致しないので拒否し、コンフィデンシャルクライアントとの取り違え（昇格やダウングレード）を防ぐ。
  if (registeredMethods.includes('none')) {
    validateClientAuthMethodAllowed(presented.method, registeredMethods);
    return;
  }

  // `private_key_jwt` は `client_secret` を使わない。
  // 使われた方式が登録されていることだけを確かめ、アサーションの検証は client-assertion.ts の関数に任せる（OIDC Core 1.0 §9）。
  if (presented.method === 'private_key_jwt') {
    validateClientAuthMethodAllowed(presented.method, registeredMethods);
    return;
  }

  // 証明書で認証する方式も `client_secret` を使わない（RFC 8705 §2）。
  // 使われた方式が登録されていることだけを確かめる。証明書の照合は、呼び出し側が済ませている（`MutualTlsClientAuthentication`）。
  if (isMutualTlsClientAuthMethod(presented.method)) {
    validateClientAuthMethodAllowed(presented.method, registeredMethods);
    return;
  }

  // コンフィデンシャルクライアントが `client_secret` を提示していなければ `invalid_client` を投げる。
  requireClientSecret(presented.clientSecret);

  // 使われた認証方式が登録された方式のどれでもなければ `invalid_client` を投げ、認証方式のダウングレードを防ぐ。
  validateClientAuthMethodAllowed(presented.method, registeredMethods);
}

/**
 * `client_secret` を登録値と定数時間で照合する。
 *
 * パブリッククライアント（登録した方式が `none`）には照合するシークレットがないので、何も確かめずに返る。
 * `clientSecretHash` が登録されていれば、提示値のハッシュをその値と比べ、`clientSecret` は使わない（{@link verifyClientSecretHash}）。
 * 登録されていなければ、提示値を `clientSecret` と比べる（{@link verifyClientSecretValue}）。
 * どちらの場合も、シークレットを提示しないコンフィデンシャルクライアントは拒否するので、シークレットを持たない `private_key_jwt` のクライアントはこの関数では認証できない（クライアントアサーションの検証が要る。OIDC Core 1.0 §9）。
 * 証明書で認証するクライアント（RFC 8705 §2）も同じで、証明書で認証したリクエストには、この関数を呼ばない。
 *
 * @spec OAuth 2.1 §7.4.1
 * @spec RFC 6749 §10.10
 * @throws {TokenError} `invalid_client`: 提示値がないとき、または提示値が登録値と一致しないとき
 * @throws {Error} 登録で `none` をほかの方式と並べているとき（{@link selectRegisteredClientAuthMethods}）
 */
export async function verifyClientSecret(
  client: Pick<TokenClientInfo, 'tokenEndpointAuthMethods' | 'clientSecret' | 'clientSecretHash'>,
  clientSecret: string | undefined,
): Promise<void> {
  if (isPublicTokenClient(client)) return;

  if (client.clientSecretHash !== undefined) {
    await verifyClientSecretHash(clientSecret, client.clientSecretHash);
    return;
  }
  await verifyClientSecretValue(clientSecret, client.clientSecret);
}

/**
 * シークレットの SHA-256 ハッシュを base64url で返す。
 *
 * 返す値は、クライアントを登録するときに {@link TokenClientInfo.clientSecretHash} に保存する値である。
 * base64url の末尾にパディング（`=`）は付けない。
 */
export async function hashClientSecret(clientSecret: string): Promise<string> {
  return sha256(clientSecret);
}

/**
 * `Basic` ヘッダーと `client_secret` の併用を拒否する。
 *
 * 1 つのリクエストで使える認証方式は 1 つだけなので、`Basic` ヘッダーとボディの `client_secret` の両方があれば拒否する。
 * 空文字列の `client_secret` は、送られなかったものとして扱う（RFC 6749 §3.2）。
 *
 * @spec OAuth 2.1 §2.3
 * @throws {TokenError} `invalid_request`: `Basic` ヘッダーがあり、ボディに空でない `client_secret` もあるとき
 */
export function validateSingleClientAuthMethod(
  hasBasicHeader: boolean,
  postSecret: string | undefined,
): void {
  if (hasBasicHeader && postSecret !== undefined && postSecret !== '') {
    throw new TokenError(
      TokenErrorCode.InvalidRequest,
      'Multiple client authentication methods provided. Use either Authorization header or request body, not both.',
    );
  }
}

/**
 * ボディのクライアントアサーションを返し、送られていなければ `undefined` を返す。
 *
 * `client_assertion_type` と `client_assertion` は組で送る（RFC 7521 §4.2）。
 * 空文字列の値は、送られなかったものとして扱う（RFC 6749 §3.2）。
 * `client_assertion_type` は JWT bearer（`urn:ietf:params:oauth:client-assertion-type:jwt-bearer`、RFC 7523 §2.2）だけを受け付ける。
 *
 * @spec RFC 7521 §4.2
 * @spec RFC 7523 §2.2
 * @throws {TokenError} `invalid_request`: 二つの一方だけが送られたとき
 * @throws {TokenError} `invalid_client`: `client_assertion_type` が JWT bearer でないとき
 */
export function extractClientAssertion(
  params: Record<string, string | undefined>,
): string | undefined {
  const assertionType = params.client_assertion_type === '' ? undefined : params.client_assertion_type;
  const assertion = params.client_assertion === '' ? undefined : params.client_assertion;
  if (assertionType === undefined && assertion === undefined) {
    return undefined;
  }
  if (assertionType === undefined || assertion === undefined) {
    throw new TokenError(
      TokenErrorCode.InvalidRequest,
      'client_assertion_type and client_assertion must be sent together',
    );
  }
  if (assertionType !== CLIENT_ASSERTION_TYPE_JWT_BEARER) {
    throw new TokenError(TokenErrorCode.InvalidClient, 'Unsupported client_assertion_type');
  }
  return assertion;
}

/**
 * クライアントアサーションと、ほかの認証方式（`Basic` ヘッダーかボディの `client_secret`）の併用を拒否する。
 *
 * 1 つのリクエストで使える認証方式は 1 つだけである（OAuth 2.1 §2.3）。
 * 空文字列の `client_secret` は、送られなかったものとして扱う（RFC 6749 §3.2）。
 *
 * @spec OAuth 2.1 §2.3
 * @throws {TokenError} `invalid_request`: `Basic` ヘッダーか空でない `client_secret` があるとき
 */
export function validateClientAssertionNotCombined(
  hasBasicHeader: boolean,
  postSecret: string | undefined,
): void {
  if (hasBasicHeader || (postSecret !== undefined && postSecret !== '')) {
    throw new TokenError(
      TokenErrorCode.InvalidRequest,
      'Multiple client authentication methods provided. Use either client_assertion or a client secret, not both.',
    );
  }
}

/**
 * クライアントアサーションで認証するリクエストのクライアント ID を返す。
 *
 * ボディに `client_id` があればそれを返す。
 * なければ、アサーションの `sub`（RFC 7523 §3 で `client_id` と同じ値）を返す（RFC 7521 §4.2 で `client_id` は省略できる）。
 * この時点では署名を確かめていないので、返した値でクライアントを引いたあと、アサーションの検証で `iss` と `sub` が一致することを確かめる。
 *
 * @spec RFC 7521 §4.2
 * @spec RFC 7523 §3
 * @throws {TokenError} `invalid_client`: `client_id` がなく、アサーションを読めないか `sub` が空でない文字列でないとき
 */
export function resolveClientAssertionClientId(
  bodyClientId: string | undefined,
  clientAssertion: string,
): string {
  if (bodyClientId !== undefined && bodyClientId !== '') {
    return bodyClientId;
  }
  const subject = decodeClientAssertion(clientAssertion).claims['sub'];
  return requireClientId(typeof subject === 'string' ? subject : undefined);
}

/**
 * ボディと `Basic` の `client_id` の一致を検証する。
 *
 * `Basic` ヘッダーと一緒にボディで送られた `client_id` は識別子として受け付けるが、`Basic` ヘッダーのクライアント ID と違えば拒否する。
 * ボディの `client_id` が省略されていれば、何も確かめない。
 *
 * @spec RFC 6749 §3.2.1
 * @throws {TokenError} `invalid_request`: ボディの `client_id` が `Basic` ヘッダーのクライアント ID と違うとき
 */
export function validateClientIdConsistency(
  bodyClientId: string | undefined,
  basicClientId: string,
): void {
  if (
    bodyClientId !== undefined &&
    bodyClientId !== basicClientId
  ) {
    throw new TokenError(
      TokenErrorCode.InvalidRequest,
      'client_id in request body does not match the Authorization header',
    );
  }
}

/**
 * クライアント ID があればそのまま返す。
 *
 * 認証しないパブリッククライアントも `client_id` を送らなければならないので、どの認証方式でも必須として確かめる。
 *
 * @spec RFC 6749 §4.1.3
 * @throws {TokenError} `invalid_client`: クライアント ID が `undefined` か空文字列のとき
 */
export function requireClientId(clientId: string | undefined): string {
  if (!clientId) {
    throw new TokenError(
      TokenErrorCode.InvalidClient,
      'Client authentication required',
    );
  }
  return clientId;
}

/**
 * リクエストが実際に使った認証方式を返す。
 *
 * 次の順に判定する。
 * - `Basic` ヘッダーがあれば `client_secret_basic`
 * - シークレットがあれば `client_secret_post`
 * - どちらもなければ `none`
 *
 * 登録された方式との照合はしない（{@link validateClientAuthMethod} が行う）。
 */
export function selectPresentedClientAuthMethod(presented: {
  hasBasicHeader: boolean;
  hasClientSecret: boolean;
}): PresentedClientCredentials['method'] {
  if (presented.hasBasicHeader) return 'client_secret_basic';
  return presented.hasClientSecret ? 'client_secret_post' : 'none';
}

/**
 * クライアントが使ってよい認証方式の一覧を返す。
 *
 * `tokenEndpointAuthMethods` が登録されていれば、その複製を返す。
 * 登録されていなければ、既定の `client_secret_basic` だけの一覧を返す。
 *
 * @spec OIDC Core 1.0 §9
 * @spec RFC 7591 §2
 * @throws {Error} 登録で `none` をほかの方式と並べているとき（パブリッククライアントかどうかが決まらないため）
 */
export function selectRegisteredClientAuthMethods(
  client: Pick<TokenClientInfo, 'tokenEndpointAuthMethods'>,
): ClientAuthMethod[] {
  const methods = client.tokenEndpointAuthMethods;
  if (methods === undefined) return ['client_secret_basic'];
  if (methods.includes('none') && methods.length > 1) {
    throw new Error('tokenEndpointAuthMethods must not list none together with another method');
  }
  return [...methods];
}

/**
 * パブリッククライアントなら true を返す。
 *
 * パブリッククライアントは登録した方式が `none` のクライアントで、クライアント認証をせず、`client_id` だけで自分を示す。
 * 方式が登録されていなければ、既定の `client_secret_basic` として扱うので false を返す。
 *
 * @spec OAuth 2.1 §2.4
 * @spec RFC 7591 §2
 * @throws {Error} 登録で `none` をほかの方式と並べているとき（{@link selectRegisteredClientAuthMethods}）
 */
export function isPublicTokenClient(client: Pick<TokenClientInfo, 'tokenEndpointAuthMethods'>): boolean {
  return selectRegisteredClientAuthMethods(client).includes('none');
}

/**
 * `client_secret` が提示されていればそのまま返す。
 *
 * コンフィデンシャルクライアントが `client_secret` を提示したことを確かめるために使う。
 *
 * @throws {TokenError} `invalid_client`: `client_secret` が `undefined` か空文字列のとき
 */
export function requireClientSecret(clientSecret: string | undefined): string {
  if (!clientSecret) {
    throw new TokenError(
      TokenErrorCode.InvalidClient,
      'Client authentication required',
    );
  }
  return clientSecret;
}

/**
 * 使われた認証方式が登録の一覧にあるかを検証する。
 *
 * 一覧にない方式を拒否するのは、認証方式のダウングレードや、パブリッククライアントとコンフィデンシャルクライアントの取り違えを防ぐためである。
 *
 * @spec OIDC Core 1.0 §9
 * @throws {TokenError} `invalid_client`: 使われた方式が `registeredMethods` にないとき
 */
export function validateClientAuthMethodAllowed(
  presentedMethod: ClientAuthMethod,
  registeredMethods: readonly ClientAuthMethod[],
): void {
  if (!registeredMethods.includes(presentedMethod)) {
    throw new TokenError(
      TokenErrorCode.InvalidClient,
      'Client authentication method is not registered for the client',
    );
  }
}

/**
 * 提示されたシークレットを登録値と定数時間で比べる。
 *
 * シークレットが `undefined` か空文字列なら比べずに拒否するので、シークレットを登録していないクライアント（`private_key_jwt` のクライアントなど）は、シークレットを提示しないリクエストでも通らない。
 * 登録値が `undefined` なら空文字列として比べるので、どの提示値とも一致しない。
 * `validateClientAuthMethod` はシークレットの方式でだけ提示を求めるので、この関数はそれに頼らず自分で拒否する（OIDC Core 1.0 §9 の `private_key_jwt` は、シークレットの照合で代えられない）。
 *
 * @spec OAuth 2.1 §7.4.1
 * @spec RFC 6749 §10.10
 * @spec OIDC Core 1.0 §9
 * @throws {TokenError} `invalid_client`: シークレットがないとき、または提示値と登録値が一致しないとき
 */
export async function verifyClientSecretValue(
  presentedSecret: string | undefined,
  registeredSecret: string | undefined,
): Promise<void> {
  const secretMatches =
    presentedSecret !== undefined &&
    presentedSecret !== '' &&
    (await timingSafeEqual(registeredSecret ?? '', presentedSecret));
  if (!secretMatches) {
    throw new TokenError(
      TokenErrorCode.InvalidClient,
      'Client authentication failed',
    );
  }
}

/**
 * シークレットのハッシュを登録値と定数時間で比べる。
 *
 * 提示されたシークレットを {@link hashClientSecret} でハッシュにしてから、登録されたハッシュと比べる。
 * シークレットが `undefined` か空文字列なら比べずに拒否するので、空文字列のハッシュが登録されていても、シークレットを提示しないリクエストは通らない。
 *
 * @spec OAuth 2.1 §7.4.1
 * @spec RFC 6749 §10.10
 * @throws {TokenError} `invalid_client`: シークレットがないとき、またはハッシュが一致しないとき
 */
export async function verifyClientSecretHash(
  presentedSecret: string | undefined,
  registeredHash: string,
): Promise<void> {
  const secretMatches =
    presentedSecret !== undefined &&
    presentedSecret !== '' &&
    (await timingSafeEqual(registeredHash, await hashClientSecret(presentedSecret)));
  if (!secretMatches) {
    throw new TokenError(
      TokenErrorCode.InvalidClient,
      'Client authentication failed',
    );
  }
}
