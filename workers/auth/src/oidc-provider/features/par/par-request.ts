/**
 * Pushed Authorization Requests (PAR) — RFC 9126 §2
 *
 * PAR エンドポイントの処理。「合成関数＋ステップ関数」の二層構成とし、
 * CLI 生成コードはステップ関数を順に呼び出して処理を組み立てられるようにする。
 */
import {
  parseRequestObject,
  RequestObjectError,
  type ParseRequestObjectOptions,
  AuthorizationError,
  AuthorizationErrorCode,
  TokenError,
  TokenErrorCode,
  extractClientCredentials,
  generateRandomString,
  parseClaimsRequestParameter,
  rejectUnsupportedRequestParams,
  resolveAuthenticatedTokenClient,
  resolveAuthorizationRedirectUri,
  resolveClientForAuthorization,
  resolveMaxAge,
  sanitizeErrorDescription,
  validateAuthorizationCodePkce,
  validateAuthorizationScope,
  validateClientAuthMethod,
  validateDisplayParameter,
  validatePromptParameter,
  validateRegisteredRedirectUris,
  validateResponseType,
  type AuthorizationRequestParams,
  type ClientResolver,
  type MutualTlsClientAuthentication,
  type PresentedClientCredentials,
  type TokenClientInfo,
  type TokenClientResolver,
} from '../../core/index.js';
import { PAR_REQUEST_URI_PREFIX } from './store-contract.js';
import type {
  PushedAuthorizationRecord,
  PushedAuthorizationRequestStore,
} from './store-contract.js';

/**
 * PAR エンドポイントのエラーコード。
 * RFC 9126 §2.3: token endpoint と同じ形式のエラーレスポンスを返す。
 */
export type ParErrorCode =
  | 'invalid_request_object'
  | 'invalid_request'
  | 'invalid_client'
  | 'invalid_scope'
  | 'unauthorized_client'
  | 'unsupported_response_type';

/**
 * PAR エンドポイントのエラー。
 *
 * バックチャネルのエンドポイントなのでリダイレクトは行わず、常に JSON で返す
 * （リダイレクト先情報を持たないのは意図的な設計）。
 */
export class ParError extends Error {
  readonly code: ParErrorCode;
  readonly errorDescription: string;

  constructor(code: ParErrorCode, errorDescription: string) {
    // RFC 6749 §5.2: error_description は安全な文字集合に限定する。
    const sanitized = sanitizeErrorDescription(errorDescription);
    super(sanitized);
    this.name = 'ParError';
    this.code = code;
    this.errorDescription = sanitized;
  }

  /** RFC 6749 §5.2: クライアント認証失敗のみ 401、それ以外は 400。 */
  get statusCode(): 400 | 401 {
    return this.code === 'invalid_client' ? 401 : 400;
  }

  /** RFC 6749 §5.2: 401 の場合のみ Basic チャレンジを返す（token endpoint と同挙動）。 */
  get wwwAuthenticate(): string | undefined {
    return this.code === 'invalid_client' ? 'Basic realm="Client Authentication"' : undefined;
  }
}

/** PAR エンドポイントの成功レスポンス（RFC 9126 §2.2）。 */
export interface PushedAuthorizationResponse {
  /** `urn:ietf:params:oauth:request_uri:<reference-value>` */
  requestUri: string;
  /** request_uri の有効期間（秒） */
  expiresIn: number;
}

/** {@link validatePushedAuthorizationParams} のオプション。 */
export interface PushedAuthorizationValidationOptions {
  /**
   * OIDF Basic OP static-client conformance 互換。true かつ confidential client が
   * PKCE を完全に省略した場合だけ省略を許容する。認可エンドポイントと同じ値を渡すこと。
   */
  allowNonPkceAuthorizationCodeFlow?: boolean;
  /**
   * `claims` パラメータ（OIDC Core 1.0 §5.5）を `JSON.parse` する前に課す最大長。
   * 未指定なら core の `DEFAULT_MAX_CLAIMS_PARAMETER_LENGTH`。
   */
  maxClaimsParameterLength?: number;
  /**
   * `scope` に `openid` を必須にするか。未指定なら `true`（OIDC Core 1.0 §3.1.2.1）。
   * `false` にすると、`openid` のないリクエストを OAuth 2.0 の認可リクエストとして受け付ける
   * （OIDC Core 1.0 §3.1.2.2）。認可エンドポイントと同じ値を渡すこと。
   */
  requireOpenIdScope?: boolean;
}

/** PAR エンドポイント処理のコンテキスト。 */
export interface PushedAuthorizationRequestContext {
  /** フォームボディのパラメータ（application/x-www-form-urlencoded） */
  params: Record<string, string>;
  /** Authorization ヘッダの値。無ければ空文字 */
  authorizationHeader: string;
  /**
   * 呼び出し側が、リクエストの TLS のクライアント証明書でクライアントを認証した結果（RFC 8705 §2）。
   * 証明書で認証していないリクエストでは省略する。
   */
  mutualTls?: MutualTlsClientAuthentication | undefined;
  /** クライアント解決。認可リクエスト検証とクライアント認証の両方に使う */
  clientResolver: ClientResolver & TokenClientResolver;
  /**
   * {@link resolveParClient} が返したクライアントと、提示された認証情報（`presented`）を検証する。
   *
   * `none` を含むすべての方式で呼ぶ（パブリッククライアントには、core の `verifyClientSecret` が何も確かめずに返る）。
   * シークレットだけを受け付ける OP は `(client, presented) => verifyClientSecret(client, presented.clientSecret)` を渡す。
   * `private_key_jwt` も受け付ける OP は、クライアントアサーションの検証（core の `decodeClientAssertion` から `consumeClientAssertionJti` まで）を渡す。
   * 証明書で認証する方式（`presented.method` が `tls_client_auth` か `self_signed_tls_client_auth`）は、`mutualTls` を作った呼び出し側が照合を済ませているので、確かめるものがない。
   * 投げた core の `TokenError` は {@link toParError} で `ParError` になり（`invalid_client` なら 401）、それ以外の例外はそのまま投げる。
   */
  verifyClientCredential: (client: TokenClientInfo, presented: PresentedClientCredentials) => Promise<void>;
  store: PushedAuthorizationRequestStore;
  /** {@link validatePushedAuthorizationParams} へ渡すオプション */
  validationOptions: PushedAuthorizationValidationOptions;
  /** request_uri の有効期間（秒）。既定 60、許容範囲 5〜600 */
  expiresInSeconds?: number;
  /** 現在時刻。テストと決定的な期限計算のために注入できる */
  now?: Date;
}

/** RFC 9126 §2.2: expires_in は "typically ... between 5 and 600 seconds"。 */
const MIN_EXPIRES_IN_SECONDS = 5;
const MAX_EXPIRES_IN_SECONDS = 600;
const DEFAULT_EXPIRES_IN_SECONDS = 60;

/** RFC 9126 §2.2 / §7.1: 参照値は暗号論的乱数で生成する（32 バイト = 256 ビット）。 */
const REFERENCE_VALUE_BYTE_LENGTH = 32;

/**
 * 有効期間が 5〜600 秒の整数でなければ例外を投げる。
 *
 * 検証するのは `request_uri` の有効期間（秒）で、範囲は RFC 9126 §2.2 が典型的な値として挙げる 5〜600 秒である。
 * 生成されたコードは設定を読み込むとき（起動時）にこの関数を呼び、範囲外の設定では、リクエストを処理する前に失敗させる。
 *
 * @throws {RangeError} 5〜600 の整数でないとき
 * @spec RFC 9126 §2.2
 */
export function assertParExpiresInSeconds(seconds: number): void {
  const isValid =
    Number.isInteger(seconds) &&
    seconds >= MIN_EXPIRES_IN_SECONDS &&
    seconds <= MAX_EXPIRES_IN_SECONDS;
  if (!isValid) {
    throw new RangeError(
      `expiresInSeconds must be an integer between ${MIN_EXPIRES_IN_SECONDS} and ${MAX_EXPIRES_IN_SECONDS} (RFC 9126 §2.2), received ${seconds}`,
    );
  }
}

/**
 * `request_uri` か `request` があれば例外を投げる。
 *
 * どちらも、PAR のリクエストボディに含めてはならないパラメータとして拒否する。
 * - `request_uri` は、PAR のリクエストに含めてはならない（RFC 9126 §2.1 の MUST NOT）。
 * - 署名付きの要求を使う場合は、先に resolvePushedRequestObject で検証した値だけを渡す。
 *
 * @throws {ParError} `invalid_request`: `request_uri` か `request` が含まれるとき
 * @spec RFC 9126 §2.1
 */
export function rejectForbiddenParParams(params: Record<string, string>): void {
  if (params['request_uri'] !== undefined) {
    throw new ParError(
      'invalid_request',
      'request_uri MUST NOT be included in a pushed authorization request',
    );
  }
  if (params['request'] !== undefined) {
    throw new ParError(
      'invalid_request',
      'The request parameter (Request Object) is not supported by this pushed authorization request endpoint',
    );
  }
}

/**
 * PAR のリクエストを送ったクライアントと、提示された認証情報を返す。
 *
 * 認証の規則はトークンエンドポイントと同じである（RFC 9126 §2.1）。
 * ボディからは `client_id`、`client_secret`、`client_assertion_type`、`client_assertion` だけを使い、認証情報の取り出し、クライアントの取得、認証方式の照合を、core の {@link extractClientCredentials}、{@link resolveAuthenticatedTokenClient}、{@link validateClientAuthMethod} の順に任せる。
 * 認証情報そのもの（シークレット、`private_key_jwt` のクライアントアサーション）は確かめないので、呼び出し側が返った `presented` を検証する（OIDC Core 1.0 §9）。
 * そのため、次の規則もトークンエンドポイントと同じになる:
 * - `Authorization` ヘッダーは `Basic` スキームだけを認証に使う。
 *   ほかのスキームのヘッダー（ゲートウェイが付ける `Bearer` など）は無視し、ボディの認証情報で認証する。
 * - 空文字列の `client_secret` は、送られなかったものとして扱う（RFC 6749 §3.2）。
 * - `Basic` ヘッダーと、ボディの空でない `client_secret` やクライアントアサーションを一緒に送ると、複数の認証方式を使ったとして `invalid_request` にする（OAuth 2.1 §2.3）。
 * - ボディの `client_id`（RFC 9126 §2.1 で認可リクエストのパラメータとして必須）を `Basic` ヘッダーと一緒に送ったときは、core が `Basic` ヘッダーのクライアント ID と一致することを確かめる。
 *   `request_uri` は、PAR のリクエストを送ったクライアントに結び付くためである（RFC 9126 §2.2）。
 *
 * `authorizationHeader` には `Authorization` ヘッダーの値を渡し、ヘッダーが無ければ空文字を渡す。
 * `mutualTls` には、呼び出し側がリクエストの TLS のクライアント証明書でクライアントを認証した結果を渡す（RFC 8705 §2）。
 * 証明書で認証していないリクエストでは省略する。core は、ほかの認証情報を送っていないリクエストで、その結果が `client_id` のクライアントのものなら、その方式を使われた方式とする。
 * core が投げた `TokenError` は {@link toParError} で `ParError` に変換して投げ、それ以外の例外はそのまま投げる。
 *
 * @throws {ParError} `invalid_client`: クライアント ID がないとき、クライアントが登録されていないとき、登録していない方式で認証したとき
 * @throws {ParError} `invalid_request`: 複数の認証方式を使ったとき、ボディの `client_id` が `Basic` ヘッダーと食い違うとき
 * @spec RFC 9126 §2.1
 * @spec OIDC Core 1.0 §9
 * @spec RFC 8705 §2
 */
export async function resolveParClient(context: {
  params: Record<string, string>;
  authorizationHeader: string;
  clientResolver: TokenClientResolver;
  mutualTls?: MutualTlsClientAuthentication | undefined;
}): Promise<{ client: TokenClientInfo; presented: PresentedClientCredentials }> {
  const { params } = context;
  try {
    const presented = extractClientCredentials({
      params: {
        client_id: params['client_id'],
        client_secret: params['client_secret'],
        client_assertion_type: params['client_assertion_type'],
        client_assertion: params['client_assertion'],
      },
      authorizationHeader: context.authorizationHeader,
      mutualTls: context.mutualTls,
    });
    const client = await resolveAuthenticatedTokenClient(presented.clientId, context.clientResolver);
    validateClientAuthMethod(client, presented);
    return { client, presented };
  } catch (error) {
    throw toParError(error);
  }
}

/**
 * パラメータを認可エンドポイントと同じ規則で検証する。
 *
 * 認可サーバーは、PAR のリクエストを、認可エンドポイントに送られた認可リクエストと同じように検証しなければならない（RFC 9126 §2.1 の MUST）。
 *
 * 認可エンドポイントの生成されたコードと同じ順序で core の関数を呼び、パラメータを拒否する検証だけをする。
 * `scope` の絞り込みのように値を組み立てる処理は、`request_uri` を展開した後に認可エンドポイントが行う。
 * 署名付きの要求では、検証したクレームだけを使う。
 *
 * core が投げた `AuthorizationError` と `TokenError` は {@link ParError} に変換して投げ、リダイレクトはしない（RFC 9126 §2.3）。
 * core の `request_not_supported` のように PAR にないエラーコードは、`invalid_request` になる。
 * それ以外の例外（クライアントのリゾルバが投げた例外など）は、変換せずにそのまま投げる。
 *
 * @throws {ParError} パラメータの検証に失敗したとき
 * @spec RFC 9126 §2.1
 * @spec RFC 9126 §2.3
 */
export async function validatePushedAuthorizationParams(
  params: Record<string, string>,
  clientResolver: ClientResolver,
  options: PushedAuthorizationValidationOptions = {},
): Promise<void> {
  const request = params as unknown as AuthorizationRequestParams;
  try {
    const client = await resolveClientForAuthorization(request, clientResolver);
    validateRegisteredRedirectUris(client.redirectUris);
    const redirectUri = resolveAuthorizationRedirectUri(request, client);
    const state = request.state;
    rejectUnsupportedRequestParams(request, redirectUri, state, {
      requestParameterSupported: false,
    });
    validateResponseType(request, client, redirectUri, state);
    validateAuthorizationScope(request, request, redirectUri, state, {
      requireOpenIdScope: options.requireOpenIdScope,
    });
    validateAuthorizationCodePkce(request, client, redirectUri, state, {
      allowNonPkceAuthorizationCodeFlow: options.allowNonPkceAuthorizationCodeFlow,
    });
    validatePromptParameter(request, redirectUri, state);
    validateDisplayParameter(request, redirectUri, state);
    resolveMaxAge(request, client, redirectUri, state);
    parseClaimsRequestParameter(request, redirectUri, state, options.maxClaimsParameterLength);
  } catch (error) {
    throw toParError(error);
  }
}

/**
 * 保存対象から必ず除外するクライアント認証パラメータ。
 *
 * PAR ボディはクライアント認証情報と認可リクエストパラメータが同居する。認証情報を
 * レコードへ残すと、シークレットがストア（永続層・ログ・バックアップ）に残り、さらに
 * 認可エンドポイントで展開されたパラメータにも混入する。認証は保存前に完了しているため
 * 保持する必要はない。
 */
const CLIENT_AUTHENTICATION_PARAMS = ['client_secret', 'client_assertion', 'client_assertion_type'];

/**
 * `request_uri` を発行し、レコードを保存して返す。
 *
 * `request_uri` は、URN の接頭辞に、32 バイトの暗号論的な乱数を base64url にした参照値を付けた値である（RFC 9126 §2.2、§7.1）。
 * 有効期限は、作成時刻（`now`、既定は現在時刻）に `expiresInSeconds`（既定は 60 秒）を足した時刻である。
 * `expiresInSeconds` は {@link assertParExpiresInSeconds} で検証する。
 *
 * `params` の `client_id` は認証したクライアントの値（`clientId`）で置き換えて保存し、クライアント認証のパラメータ（`client_secret`、`client_assertion`、`client_assertion_type`）は保存しない。
 * 保存しないのは、シークレットがストアに残り（ログやバックアップにも残り）、認可エンドポイントで展開したパラメータにも混ざるのを防ぐためである。
 * 認証は保存の前に済んでいるので、保存しておく必要もない。
 * 呼び出し側が渡したオブジェクトは変更しない。
 *
 * @throws {RangeError} `expiresInSeconds` が 5〜600 の整数でないとき
 * @spec RFC 9126 §2.2
 */
export async function createPushedAuthorizationRecord(options: {
  clientId: string;
  params: Record<string, string>;
  store: PushedAuthorizationRequestStore;
  expiresInSeconds?: number;
  now?: Date;
}): Promise<PushedAuthorizationRecord> {
  const expiresInSeconds = options.expiresInSeconds ?? DEFAULT_EXPIRES_IN_SECONDS;
  assertParExpiresInSeconds(expiresInSeconds);

  const storedParams: Record<string, string> = { ...options.params, client_id: options.clientId };
  for (const name of CLIENT_AUTHENTICATION_PARAMS) {
    delete storedParams[name];
  }

  const createdAt = options.now ?? new Date();
  const record: PushedAuthorizationRecord = {
    requestUri: PAR_REQUEST_URI_PREFIX + generateRandomString(REFERENCE_VALUE_BYTE_LENGTH),
    clientId: options.clientId,
    params: storedParams,
    createdAt,
    expiresAt: new Date(createdAt.getTime() + expiresInSeconds * 1000),
  };
  await options.store.save(record);
  return record;
}

/**
 * レコードから 201 レスポンスのボディを組み立てて返す。
 *
 * `requestUri` にはレコードの `requestUri` を、`expiresIn` には有効期限と作成時刻の差を秒に丸めた値を入れる。
 *
 * @spec RFC 9126 §2.2
 */
export function buildPushedAuthorizationResponse(
  record: PushedAuthorizationRecord,
): PushedAuthorizationResponse {
  return {
    requestUri: record.requestUri,
    expiresIn: Math.round((record.expiresAt.getTime() - record.createdAt.getTime()) / 1000),
  };
}

/**
 * PAR のリクエストを処理し、レスポンスのボディを返す。
 *
 * 次の処理を、この順に行う。
 * 1. 禁止されたパラメータを拒否する（{@link rejectForbiddenParParams}）。
 * 2. クライアントと、提示された認証情報を決める（{@link resolveParClient}）。
 * 3. 提示された認証情報を、呼び出し側が渡した `verifyClientCredential` で検証する。投げた `TokenError` は {@link toParError} で `ParError` にする。
 * 4. パラメータを検証する（{@link validatePushedAuthorizationParams}）。
 * 5. レコードを保存する（{@link createPushedAuthorizationRecord}）。クライアント認証のパラメータは保存しない。
 * 6. レスポンスを組み立てる（{@link buildPushedAuthorizationResponse}）。
 *
 * `verifyClientCredential` が OAuth のエラー（`TokenError`、`AuthorizationError`）以外の例外を投げたときは、その例外をそのまま投げ、レコードは保存しない。
 *
 * 生成されたコードは、通常この関数を使わずに、それぞれの関数を順に呼ぶ。
 * 検証を差し替えたり取り除いたりできるようにするためである。
 *
 * @throws {ParError} どれかの処理が失敗したとき（`verifyClientCredential` が `invalid_client` の `TokenError` を投げたときは、401 の `invalid_client`）
 * @throws {RangeError} `expiresInSeconds` が 5〜600 の整数でないとき
 * @spec RFC 9126 §2
 * @spec OIDC Core 1.0 §9
 */
export async function handlePushedAuthorizationRequest(
  context: PushedAuthorizationRequestContext,
): Promise<PushedAuthorizationResponse> {
  rejectForbiddenParParams(context.params);

  const { client, presented } = await resolveParClient({
    params: context.params,
    authorizationHeader: context.authorizationHeader,
    clientResolver: context.clientResolver,
    mutualTls: context.mutualTls,
  });
  try {
    await context.verifyClientCredential(client, presented);
  } catch (error) {
    throw toParError(error);
  }
  const clientId = presented.clientId;

  // `client_id` を、認証したクライアントの値に置き換えてから検証する。
  // ボディに `client_id` がないときも、検証で `client_id` を使えるようにするためである。
  const params = { ...context.params, client_id: clientId };
  await validatePushedAuthorizationParams(params, context.clientResolver, context.validationOptions);

  const record = await createPushedAuthorizationRecord({
    clientId,
    params,
    store: context.store,
    expiresInSeconds: context.expiresInSeconds,
    now: context.now,
  });

  return buildPushedAuthorizationResponse(record);
}

/**
 * core のエラーを `ParError` に変換して返す。
 *
 * `ParError` はそのまま返し、`TokenError` と `AuthorizationError` は、エラーコードを変換し、説明（`errorDescription`）を引き継いだ `ParError` にする。
 * それ以外の例外は、変換せずにそのまま返す。
 * 呼び出し側はそれをそのまま投げるので、例外は失われず、500 として扱われる。
 * {@link resolveParClient} の後に行う認証情報の検証（シークレットの照合や `private_key_jwt` のクライアントアサーションの検証）のエラーも、これで PAR のエラーにする。
 * その検証を呼ぶのは、生成コードの PAR のステップ（Hono などの `authenticate-client` ステップと Next.js の PAR のルート）と、{@link handlePushedAuthorizationRequest} が呼ぶ `verifyClientCredential` である。
 *
 * @spec RFC 9126 §2.3
 */
export function toParError(error: unknown): unknown {
  if (error instanceof ParError) return error;
  if (error instanceof TokenError) return new ParError(toParErrorCodeFromToken(error.error), error.errorDescription);
  if (error instanceof AuthorizationError) {
    return new ParError(toParErrorCodeFromAuthorization(error.error), error.errorDescription);
  }
  return error;
}

/**
 * `TokenError` のコードを PAR 用に変換して返す。
 *
 * `invalid_client`、`unauthorized_client`、`invalid_scope` は同じコードを返し、それ以外（`invalid_grant`、`unsupported_grant_type` など）はすべて `invalid_request` にする。
 *
 * @spec RFC 9126 §2.3
 */
function toParErrorCodeFromToken(code: TokenErrorCode): ParErrorCode {
  switch (code) {
    case TokenErrorCode.InvalidClient:
      return 'invalid_client';
    case TokenErrorCode.UnauthorizedClient:
      return 'unauthorized_client';
    case TokenErrorCode.InvalidScope:
      return 'invalid_scope';
    default:
      return 'invalid_request';
  }
}

/**
 * `AuthorizationError` のコードを PAR 用に変換して返す。
 *
 * `invalid_scope`、`unauthorized_client`、`unsupported_response_type` は同じコードを返し、それ以外（`login_required` などのユーザーの操作が必要なことを示すコードや、`invalid_request_object` など）はすべて `invalid_request` にする。
 *
 * @spec RFC 9126 §2.3
 */
function toParErrorCodeFromAuthorization(code: AuthorizationErrorCode): ParErrorCode {
  switch (code) {
    case AuthorizationErrorCode.InvalidScope:
      return 'invalid_scope';
    case AuthorizationErrorCode.UnauthorizedClient:
      return 'unauthorized_client';
    case AuthorizationErrorCode.UnsupportedResponseType:
      return 'unsupported_response_type';
    default:
      // 残りのコードは、すべて `invalid_request` にする。
      // RFC 9126 §2.3 は PAR 固有のエラーコードを追加していない。
      // 認可エンドポイント固有の、ユーザーの操作が必要なことを示すコード（`login_required` など）は、PAR のリクエストの検証では発生しない。
      return 'invalid_request';
  }
}

/**
 * 認証済みのクライアントが PAR で渡した JAR の署名、宛先と有効期間を確かめる。
 * 署名の外から認可パラメーターを補わず、検証後は通常の PAR と同じ処理へ渡す。
 * @spec RFC 9126 §3
 * @spec FAPI 2.0 Message Signing §5.3.1
 */
export async function resolvePushedRequestObject(
  params: Record<string, string>,
  options: Pick<ParseRequestObjectOptions, 'loadJwks' | 'supportedSigningAlgs' | 'requiredSigningAlg'> & {
    issuer: string;
    clientId: string;
    now?: number;
  },
): Promise<Record<string, string>> {
  const invalid = new ParError('invalid_request_object', 'Invalid signed authorization request');
  if (params.request === undefined) throw new ParError('invalid_request', 'A signed request is required');
  if (Object.keys(params).some(key => !['request', 'client_id'].includes(key))) throw invalid;
  let claims: Record<string, unknown>;
  try {
    claims = await parseRequestObject(params.request, { ...options, allowUnsigned: false });
  } catch (error) {
    if (error instanceof RequestObjectError) throw invalid;
    throw error;
  }
  const { iss, aud, exp, nbf, iat } = claims;
  const now = options.now ?? Math.floor(Date.now() / 1000);
  if (iss !== options.clientId || claims.client_id !== options.clientId) throw invalid;
  if (aud !== options.issuer && !(Array.isArray(aud) && aud.every(v => typeof v === 'string') && aud.includes(options.issuer))) throw invalid;
  if (typeof nbf !== 'number' || nbf < now - 3600 || nbf > now + 10) throw invalid;
  if (typeof exp !== 'number' || exp <= now || exp <= nbf || exp > nbf + 3600) throw invalid;
  if (iat !== undefined && (typeof iat !== 'number' || !Number.isFinite(iat) || iat > now + 10)) throw invalid;
  const fields: Record<string, string> = Object.create(null);
  for (const [name, value] of Object.entries(claims)) {
    if (['iss', 'aud', 'exp', 'nbf', 'iat', 'jti'].includes(name)) continue;
    if (['request', 'request_uri', ...CLIENT_AUTHENTICATION_PARAMS].includes(name)) throw invalid;
    if (name === 'claims' && value && typeof value === 'object') fields[name] = JSON.stringify(value);
    else if (name === 'max_age' && typeof value === 'number') fields[name] = String(value);
    else if (typeof value === 'string') fields[name] = value;
    else throw invalid;
  }
  return fields;
}
