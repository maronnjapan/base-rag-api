import type { EndpointResponse } from './endpoints/response.js';
import type { ProviderRequest } from './http.js';

/**
 * 差し込んだ関数が返した値。同じリクエストで後に動く関数が、`results` として受け取る。
 *
 * 関数が返したオブジェクトの項目が、名前ごとに入る。同じ名前は、後から返した値になる。
 * 項目の型は unknown である。型を付けるには、steps.config.ts に次のように書く。
 *
 *   declare module './step-values.js' {
 *     interface StepResults { tenant?: string }
 *   }
 */
export interface StepResults {
  /** 応答の印なので、値の名前には使えない。 */
  status?: never;
  [name: string]: unknown;
}

/** 使える値がない位置で受け取る値。 */
export type NoValues = Readonly<Record<never, never>>;
/** 差し込む関数が受け取る引数。 */
export type StepInput<Values> = Values & { readonly results: Readonly<StepResults> };
type Returned<Value> = Value | null | undefined | void | Promise<Value | null | undefined | void>;
/** StepResults の項目のうち、名前が決まっているもの。 */
type Named = { [Name in keyof StepResults as string extends Name ? never : Name]: StepResults[Name] };
/** 後の関数に渡す値。interface で型を付けたオブジェクトも返せる。Promise、関数、配列は値にならない。 */
type Passed = StepResults | (object & Named & { then?: never; call?: never; length?: never });

/** 差し込む関数。返した値は、同じリクエストで後に動く関数が `results` として受け取る。応答は返せない。 */
export type StepFunction<Values> = (input: StepInput<Values>) => Returned<Passed>;

/**
 * 応答を返せる関数。
 *
 * `canRespond` が true のとき、`run` が `status` を持つオブジェクトを返すと、それを応答として返し、リクエストの処理はそこで終わる。
 * `status` を持たないオブジェクトは、後の関数に渡す値になる。何も返さなければ次へ進む。
 */
export interface RespondingStep<Values> {
  run: (input: StepInput<Values>) => Returned<EndpointResponse | Passed>;
  canRespond: true;
}

type Insert<Values> = readonly (StepFunction<Values> | RespondingStep<Values>)[];

/** `/authorize` の `resolve-client` の後で使える値。 */
export interface AuthorizeAfterResolveClient {
  /** 認可を求めるクライアントの ID。 */
  clientId: string;
}

/** `/authorize` の `resolve-redirect-uri` の後で使える値。 */
export interface AuthorizeAfterResolveRedirectUri extends AuthorizeAfterResolveClient {
  /** 応答を返すリダイレクト URI。 */
  redirectUri: string;
}

/** `/authorize` の `validate-request` の後で使える値。 */
export interface AuthorizeAfterValidateRequest extends AuthorizeAfterResolveRedirectUri {
  /** クライアントが求めたスコープ。 */
  scopes: readonly string[];
  /** リクエストの `login_hint`。なければ undefined。 */
  loginHint: string | undefined;
  /** リクエストの `acr_values`（空白区切り）。なければ undefined。 */
  acrValues: string | undefined;
}

/** `/authorize` の `verify-id-token-hint` の後で使える値。 */
export interface AuthorizeAfterVerifyIdTokenHint extends AuthorizeAfterValidateRequest {
  /** 検証した `id_token_hint` が示すユーザー。なければ undefined。 */
  hintedSubject: string | undefined;
}

/** `/login` の `load-transaction` の後で使える値。 */
export interface LoginAfterLoadTransaction {
  /** 認可を求めるクライアントの ID。 */
  clientId: string;
  /** 応答を返すリダイレクト URI。 */
  redirectUri: string;
  /** クライアントが求めたスコープ。認める条件を満たさない `offline_access` は、`/authorize` で除いてある。 */
  scopes: readonly string[];
  /** リクエストの `login_hint`。なければ undefined。 */
  loginHint: string | undefined;
  /** リクエストの `acr_values`（空白区切り）。なければ undefined。 */
  acrValues: string | undefined;
}

/** `/login` の `authenticate-user` の後で使える値。 */
export interface LoginAfterAuthenticateUser extends LoginAfterLoadTransaction {
  /** 認証したユーザー。 */
  subject: string;
}

/** `/login` の `record-login-failure` の後で使える値。 */
export interface LoginAfterRecordLoginFailure extends LoginAfterLoadTransaction {
  /** 残りの試行回数。0 ならロックアウトした。 */
  remainingAttempts: number;
}

/** `/login` の `establish-session` の後で使える値。 */
export interface LoginAfterEstablishSession extends LoginAfterAuthenticateUser {
  /** ユーザーが認証した時刻（Unix 時刻の秒）。 */
  authTime: number;
}

/** `/consent` の `load-transaction` の後で使える値。 */
export interface ConsentAfterLoadTransaction {
  /** 認可を求めるクライアントの ID。 */
  clientId: string;
  /** 応答を返すリダイレクト URI。 */
  redirectUri: string;
  /** クライアントが求めたスコープ。認める条件を満たさない `offline_access` は、`/authorize` で除いてある。 */
  scopes: readonly string[];
  /** リクエストの `login_hint`。なければ undefined。 */
  loginHint: string | undefined;
  /** リクエストの `acr_values`（空白区切り）。なければ undefined。 */
  acrValues: string | undefined;
}

/** `/consent` の `require-authenticated-subject` の後で使える値。 */
export interface ConsentAfterRequireAuthenticatedSubject extends ConsentAfterLoadTransaction {
  /** ログインしているユーザー。 */
  subject: string;
  /** ユーザーが認証した時刻（Unix 時刻の秒）。 */
  authTime: number;
}

/** `/consent` の `issue-authorization-code` の後で使える値。 */
export interface ConsentAfterIssueAuthorizationCode extends ConsentAfterRequireAuthenticatedSubject {
  /** ユーザーが許可したスコープ。 */
  grantedScopes: readonly string[];
}

/** `/token` の `parse-request` の後で使える値。 */
export interface TokenAfterParseRequest {
  /** リクエストの `grant_type`。まだ検証していない。 */
  grantType: string;
}

/** `/token` の `authenticate-client` の後で使える値。 */
export interface TokenAfterAuthenticateClient extends TokenAfterParseRequest {
  /** 認証したクライアントの ID。 */
  clientId: string;
  /** そのクライアントが要求してよいスコープ。制限がなければ undefined。 */
  clientScopes: readonly string[] | undefined;
}

/** `/token` の `validate-authorization-code-grant` の後で使える値。 */
export interface TokenAfterValidateAuthorizationCodeGrant extends TokenAfterAuthenticateClient {
  /** トークンに付くスコープ。 */
  scopes: readonly string[];
}

/** `/token` の `resolve-subject` の後で使える値。 */
export interface TokenAfterResolveSubject extends TokenAfterValidateAuthorizationCodeGrant {
  /** トークンの対象のユーザー。 */
  subject: string;
  /** ユーザーが認証した時刻（Unix 時刻の秒）。記録がなければ undefined。 */
  authTime: number | undefined;
}

/** `/token` の `decide-refresh-token-issuance` の後で使える値。 */
export interface TokenAfterDecideRefreshTokenIssuance extends TokenAfterResolveSubject {
  /** リフレッシュトークンを発行するなら true。 */
  issuesRefreshToken: boolean;
}

/** `/token` の `resolve-acr-amr` の後で使える値。 */
export interface TokenAfterResolveAcrAmr extends TokenAfterDecideRefreshTokenIssuance {
  /** トークンに入れる `acr`。`acrResolver` を渡していない OP では、クライアントが求めた値がそのまま入るので、認証の強さを確かめるのには使えない。なければ undefined。 */
  acr: string | undefined;
  /** ユーザーの認証の方法（`amr`）。記録がなければ undefined。 */
  amr: readonly string[] | undefined;
}

/** `/userinfo` の `resolve-access-token` の後で使える値。 */
export interface UserinfoAfterResolveAccessToken {
  /** アクセストークンを受け取ったクライアントの ID。 */
  clientId: string;
  /** アクセストークンの対象のユーザー。 */
  subject: string;
  /** アクセストークンのスコープ。 */
  scopes: readonly string[];
}

/** 足すルート。 */
export interface CustomRoute {
  /** OP のほかのルートと重ならない絶対パス。 */
  path: string;
  methods: readonly ('GET' | 'POST')[];
  run: (request: ProviderRequest) => EndpointResponse | Promise<EndpointResponse>;
}

/** ステップの名前ごとに、その直後に動かす関数を並べる。 */
export interface StepConfig {
  '/.well-known/openid-configuration'?: {
    /** 公開する署名アルゴリズムを集める */
    'collect-signing-algorithms'?: Insert<NoValues>;
    /** OP のメタデータを組み立てる */
    'build-metadata'?: Insert<NoValues>;
  };
  '/.well-known/oauth-authorization-server'?: {
    /** 公開する署名アルゴリズムを集める */
    'collect-signing-algorithms'?: Insert<NoValues>;
    /** OP のメタデータを組み立てる */
    'build-metadata'?: Insert<NoValues>;
  };
  '/.well-known/jwks.json'?: {
    /** 登録済みの署名鍵をすべて集める */
    'collect-public-keys'?: Insert<NoValues>;
    /** 公開鍵を JWK Set にまとめる */
    'export-jwks'?: Insert<NoValues>;
  };
  '/authorize'?: {
    /** 認可リクエストを解析する */
    'parse-request'?: Insert<NoValues>;
    /** プッシュされた request_uri を展開する */
    'resolve-pushed-request'?: Insert<NoValues>;
    /** クライアントを特定する */
    'resolve-client'?: Insert<AuthorizeAfterResolveClient>;
    /** redirect_uri を確定し、エラーの返し先を決める */
    'resolve-redirect-uri'?: Insert<AuthorizeAfterResolveRedirectUri>;
    /** リクエストのパラメータを検証する */
    'validate-request'?: Insert<AuthorizeAfterValidateRequest>;
    /** 認可コードを束縛する鍵（dpop_jkt）を確かめる */
    'validate-dpop-jkt'?: Insert<AuthorizeAfterValidateRequest>;
    /** 認可トランザクションを作って保存する */
    'create-transaction'?: Insert<AuthorizeAfterValidateRequest>;
    /** ほかの値と併用された prompt=none を拒否する */
    'validate-prompt-combination'?: Insert<AuthorizeAfterValidateRequest>;
    /** id_token_hint を検証する */
    'verify-id-token-hint'?: Insert<AuthorizeAfterVerifyIdTokenHint>;
    /** prompt=none: 画面を出さずに認証する */
    'authenticate-silently'?: Insert<AuthorizeAfterVerifyIdTokenHint>;
    /** SSO: 有効な OP のセッションを再利用する */
    'reuse-session'?: Insert<AuthorizeAfterVerifyIdTokenHint>;
  };
  '/login'?: {
    /** 別オリジンからのフォーム POST を拒否する */
    'reject-cross-origin-post'?: Insert<NoValues>;
    /** Cookie が指すトランザクションを読み込む（GET と POST の両方で動く） */
    'load-transaction'?: Insert<LoginAfterLoadTransaction>;
    /** csrf_token をトランザクションと照合する */
    'validate-csrf-token'?: Insert<LoginAfterLoadTransaction>;
    /** 認証情報を確かめる */
    'authenticate-user'?: Insert<LoginAfterAuthenticateUser>;
    /** 失敗した試行を数える（ロックアウト） */
    'record-login-failure'?: Insert<LoginAfterRecordLoginFailure>;
    /** ログイン画面の表示内容を組み立てる（GET と POST の両方で動く） */
    'describe-login-screen'?: Insert<LoginAfterLoadTransaction>;
    /** prompt=login: 既存のセッションを破棄する */
    'discard-session-for-fresh-login'?: Insert<LoginAfterAuthenticateUser>;
    /** ブラウザに OP のセッションを確立する */
    'establish-session'?: Insert<LoginAfterEstablishSession>;
    /** 認証したサブジェクトを同意のために保存する */
    'hand-off-to-consent'?: Insert<LoginAfterEstablishSession>;
  };
  '/consent'?: {
    /** 別オリジンからのフォーム POST を拒否する */
    'reject-cross-origin-post'?: Insert<NoValues>;
    /** Cookie が指すトランザクションを読み込む（GET と POST の両方で動く） */
    'load-transaction'?: Insert<ConsentAfterLoadTransaction>;
    /** 同意画面の表示内容を組み立てる */
    'describe-consent-screen'?: Insert<ConsentAfterLoadTransaction>;
    /** csrf_token をトランザクションと照合する */
    'validate-csrf-token'?: Insert<ConsentAfterLoadTransaction>;
    /** 明示的な承認を求める */
    'validate-decision'?: Insert<ConsentAfterLoadTransaction>;
    /** ログイン済みのサブジェクトを取り出す */
    'require-authenticated-subject'?: Insert<ConsentAfterRequireAuthenticatedSubject>;
    /** 認可コードを発行する */
    'issue-authorization-code'?: Insert<ConsentAfterIssueAuthorizationCode>;
    /** 同意とグラントを記録する */
    'record-consent'?: Insert<ConsentAfterIssueAuthorizationCode>;
  };
  '/token'?: {
    /** トークンリクエストを解析する */
    'parse-request'?: Insert<TokenAfterParseRequest>;
    /** DPoP proof に認可サーバーの nonce を求め、次の nonce を渡す */
    'require-dpop-nonce'?: Insert<TokenAfterParseRequest>;
    /** クライアント証明書でクライアントを認証する */
    'authenticate-mtls-client'?: Insert<TokenAfterParseRequest>;
    /** クライアントを認証する */
    'authenticate-client'?: Insert<TokenAfterAuthenticateClient>;
    /** リフレッシュトークンを束縛した証明書を確かめる */
    'validate-certificate-grant-binding'?: Insert<TokenAfterAuthenticateClient>;
    /** クライアント証明書を確かめ、トークンを束縛する証明書を決める */
    'bind-client-certificate'?: Insert<TokenAfterAuthenticateClient>;
    /** DPoP proof を検証し、トークンを束縛する鍵を決める */
    'verify-dpop-proof'?: Insert<TokenAfterAuthenticateClient>;
    /** 認可コードとリフレッシュトークンを束縛した鍵を確かめる */
    'validate-dpop-grant-binding'?: Insert<TokenAfterAuthenticateClient>;
    /** 送信者制約のないトークンの発行を断る */
    'require-sender-constraint'?: Insert<TokenAfterAuthenticateClient>;
    /** client_credentials グラントに応答する */
    'dispatch-client-credentials'?: Insert<TokenAfterAuthenticateClient>;
    /** grant_type を検証する */
    'validate-grant-type'?: Insert<TokenAfterAuthenticateClient>;
    /** refresh_token グラントを検証する */
    'validate-refresh-token-grant'?: Insert<TokenAfterAuthenticateClient>;
    /** authorization_code グラントを検証する */
    'validate-authorization-code-grant'?: Insert<TokenAfterValidateAuthorizationCodeGrant>;
    /** 署名鍵を選ぶ */
    'select-signing-keys'?: Insert<TokenAfterValidateAuthorizationCodeGrant>;
    /** サブジェクト、auth_time、nonce を取り出す */
    'resolve-subject'?: Insert<TokenAfterResolveSubject>;
    /** リフレッシュトークンを発行するか決める */
    'decide-refresh-token-issuance'?: Insert<TokenAfterDecideRefreshTokenIssuance>;
    /** トークンに含める acr と amr を決める */
    'resolve-acr-amr'?: Insert<TokenAfterResolveAcrAmr>;
    /** アクセストークンを発行する */
    'issue-access-token'?: Insert<TokenAfterResolveAcrAmr>;
    /** ID トークンを発行する */
    'issue-id-token'?: Insert<TokenAfterResolveAcrAmr>;
    /** アクセストークンのレコードを保存する */
    'persist-access-token'?: Insert<TokenAfterResolveAcrAmr>;
    /** リフレッシュトークンを発行して保存する */
    'issue-refresh-token'?: Insert<TokenAfterResolveAcrAmr>;
    /** 古いリフレッシュトークンを失効させる */
    'revoke-rotated-refresh-token'?: Insert<TokenAfterResolveAcrAmr>;
    /** トークンレスポンスのボディを組み立てる */
    'build-token-response'?: Insert<TokenAfterResolveAcrAmr>;
  };
  '/userinfo'?: {
    /** DPoP のチャレンジを並べ、DPoP スキームのアクセストークンを読んで DPoP proof を検証する */
    'read-dpop-access-token'?: Insert<NoValues>;
    /** Bearer トークンを読み取る */
    'parse-access-token'?: Insert<NoValues>;
    /** アクセストークンを取得して検証する */
    'resolve-access-token'?: Insert<UserinfoAfterResolveAccessToken>;
    /** トークンを束縛した鍵と提示の仕方を照らし合わせる */
    'verify-dpop-access-token'?: Insert<UserinfoAfterResolveAccessToken>;
    /** トークンを束縛した証明書と提示された証明書を照らし合わせる */
    'verify-certificate-bound-access-token'?: Insert<UserinfoAfterResolveAccessToken>;
    /** トークンで開示できるクレームを決める */
    'resolve-claims'?: Insert<UserinfoAfterResolveAccessToken>;
    /** レスポンスを組み立てる（JSON か署名付き JWT） */
    'build-response'?: Insert<UserinfoAfterResolveAccessToken>;
  };
  '/revoke'?: {
    /** 失効リクエストを解析する */
    'parse-request'?: Insert<NoValues>;
    /** クライアント証明書でクライアントを認証する */
    'authenticate-mtls-revocation-client'?: Insert<NoValues>;
    /** クライアントを認証する */
    'authenticate-client'?: Insert<NoValues>;
    /** 提示されたトークンを取得する */
    'resolve-token'?: Insert<NoValues>;
    /** トークンと同じグラントのトークンを失効させる */
    'revoke-token'?: Insert<NoValues>;
  };
  '/par'?: {
    /** プッシュされた認可リクエストを解析する */
    'parse-request'?: Insert<NoValues>;
    /** プッシュする DPoP proof に認可サーバーの nonce を求め、次の nonce を渡す */
    'require-pushed-dpop-nonce'?: Insert<NoValues>;
    /** クライアント証明書でクライアントを認証する */
    'authenticate-mtls-pushing-client'?: Insert<NoValues>;
    /** プッシュしたクライアントを認証する */
    'authenticate-client'?: Insert<NoValues>;
    /** プッシュした認可リクエストを DPoP の鍵に束縛する */
    'bind-pushed-dpop-key'?: Insert<NoValues>;
    /** /authorize と同じ規則でリクエストを検証する */
    'validate-request'?: Insert<NoValues>;
    /** 新しい request_uri でリクエストを保存する */
    'store-request'?: Insert<NoValues>;
  };
  routes?: readonly CustomRoute[];
}

/** 設定をそのまま返す。書いた位置から、関数の引数の型が決まる。 */
export function defineSteps(config: StepConfig): StepConfig {
  return config;
}

/**
 * 1 つの位置の関数を順に動かし、応答を返した関数があれば、その応答を返す。生成したコードが呼ぶ。
 *
 * 関数が返した値は `results` に入れ、後の関数に渡す。
 *
 * @throws `canRespond` のない関数が `status` を持つオブジェクトを返したとき。応答のつもりで返した値を見過ごすと、断るはずのリクエストが先へ進むためである。
 */
export async function runSteps<Values extends object>(
  functions: Insert<Values> | undefined,
  values: Values,
  results: StepResults,
): Promise<EndpointResponse | undefined> {
  for (const entry of functions ?? []) {
    const canRespond = typeof entry !== 'function' && entry.canRespond;
    const returned = await (typeof entry === 'function' ? entry({ ...values, results }) : entry.run({ ...values, results }));
    if (returned === undefined || returned === null) continue;
    if (typeof returned !== 'object') throw new Error('steps.config.ts: a function must return an object or nothing');
    if (!('status' in returned)) Object.assign(results, returned);
    else if (!canRespond) throw new Error('steps.config.ts: a function that returns a response needs canRespond: true');
    else return checkedResponse(returned as EndpointResponse);
  }
  return undefined;
}

/**
 * 関数が返した応答を、送れる形かを確かめて返す。
 *
 * `text` は文字列にそろえる。Hono の `html` が返す HTML は、文字列ではなく String オブジェクトである。
 *
 * @throws `status` が 200 から 599 の整数でないとき。`Response.json()` などで作った Fetch API の `Response` のとき（ヘッダーと本文を読めない）。
 */
export function checkedResponse(response: EndpointResponse): EndpointResponse {
  const { status, text } = response;
  const isText = typeof text === 'string' || (text as unknown) instanceof String;
  if (Number.isInteger(status) && status >= 200 && status <= 599 && (text === undefined || isText)) {
    return isText ? { ...response, text: String(text) } : response;
  }
  throw new Error('steps.config.ts: a response is { status, headers, body }, with a number from 200 to 599 as its status');
}
