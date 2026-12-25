/**
 * What a feature can add to the provider.
 *
 * Each directory under features/ is one feature, and its feature.ts describes
 * it with defineFeature(): the routes it serves, the discovery metadata it
 * advertises, the dependencies it adds for its own steps, the defaults it
 * adds to the provider settings, the grants it answers at the token
 * endpoint, the response types it answers at /authorize besides code, the
 * response modes it restores at /consent, the login methods it shows on the
 * login page, the headers it lets browser-based clients send to and read
 * from the protected endpoints (CORS), and whether it identifies the browser
 * sessions to the clients, what it adds to a successful authorization
 * response of a browser session and what it does when the logout endpoint
 * ends one. These are the hooks; the rest of the provider reads them through
 * the functions below and never imports a feature.
 *
 * Logic that runs inside one of the provider's pipelines is not a hook: the
 * pipeline.ts of that endpoint calls the step of the feature in a block whose
 * marker line names it, `// [step-id] (feature: <id>) Label — Spec`.
 *
 * features/enabled.ts lists the features of this provider. Remove a feature
 * by deleting its directory, its lines there, the owner blocks that name it
 * in the pipelines (with their imports) and the lines of its steps in the
 * endpoint.ts files (with the edges to and from them).
 */
import type { OidcProviderOptions } from '../app.js';
import type { ProviderConfig } from '../config.js';
import type { BaseProviderDependencies, ProviderDependencies } from '../dependencies.js';
import type { AuthorizationResponseModeHandler } from '../endpoints/authorize/response-mode.js';
import type { AuthorizationResponseTypeHandler } from '../endpoints/authorize/response-type.js';
import type { LoginMethod } from '../endpoints/login/login-method.js';
import type { LoginMethodView } from '../endpoints/login/login-method-view.js';
import type { ScreenRoute } from '../pages/screen.js';
import type { ProviderStores } from '../store.js';

/** What a context hook can read while the provider builds its dependencies. */
export interface FeatureContextInput {
  /**
   * The dependencies of every provider, built so far: the values of the
   * provider, with what the features before this one replaced. The values the
   * other features add for their own steps are not part of it.
   */
  deps: BaseProviderDependencies;
  options: OidcProviderOptions;
  stores: ProviderStores;
}

/**
 * The dependencies a feature adds for its own steps (the members it declared
 * on ProviderDependencies, `declare module '../../dependencies.js'`). A
 * function runs when the provider builds its dependencies, once per request;
 * a value it returns under a name the provider already has replaces that
 * value.
 */
export type FeatureContext =
  | Readonly<Partial<ProviderDependencies>>
  | ((input: FeatureContextInput) => Partial<ProviderDependencies> | Promise<Partial<ProviderDependencies>>);

/** The successful authorization response a session.authorizationResponse hook adds to. */
export interface SessionAuthorizationResponseInput {
  /** The client the response goes to. */
  clientId: string;
  /** The redirect URI the response goes to. */
  redirectUri: string;
  /**
   * The session id of the session cookie of the browser session the End-User
   * was authenticated with. Whoever holds it is signed in as the End-User, so
   * it never leaves the provider as it is.
   */
  sessionId: string;
}

/** What the features add to a successful authorization response. */
export interface AuthorizationResponseExtras {
  /**
   * Parameters the response carries besides its own (session_state, OIDC
   * Session Management 1.0 §2), in every response mode: they are added
   * before the response mode encodes the response.
   */
  parameters: Record<string, string>;
  /** Set-Cookie values the HTTP response of the authorization response carries. */
  cookies: string[];
}

/**
 * The dependencies a session.ended hook reads: the settings, the registered
 * clients (their logout URIs), the ID Token signing keys (a logout token is
 * signed like the ID Tokens of its client) and the fetch for the URLs a
 * client registered.
 */
export type SessionEndedDependencies = Pick<
  ProviderDependencies,
  'config' | 'clientResolver' | 'idTokenSigningKeys' | 'outboundFetch'
>;

/** The browser session the logout endpoint ended, as a session.ended hook reads it. */
export interface SessionEndedInput {
  /**
   * The session id of the session cookie. Whoever holds it is signed in as
   * the End-User, so it never leaves the provider: send sid instead.
   */
  sessionId: string;
  /** The sid of the session, as its ID Tokens carry it (sessionIdClaimOf() of session.ts). */
  sid: string;
  /** The End-User of the session. */
  subject: string;
  /** The clients the session logged into (BrowserSessionStorage.listClients()), without duplicates and in no set order. */
  clientIds: readonly string[];
}

/** What a session.ended hook adds to the answer of the logout endpoint. */
export interface SessionEndedResult {
  /** Set-Cookie values the answer carries. */
  cookies?: string[];
  /** URIs the logout page opens, one iframe each (OIDC Front-Channel Logout 1.0 §3). */
  frontchannelLogoutUris?: string[];
}

export interface Feature {
  /** The id of --enable / --disable. */
  readonly id: string;
  readonly routes?: readonly ScreenRoute[];
  /**
   * Members added to the provider metadata (OIDC Discovery 1.0 §3). An array
   * is merged with the array the provider already advertises under that name;
   * any other value replaces it.
   */
  readonly discovery?: (issuer: string, config: ProviderConfig) => Record<string, unknown>;
  readonly context?: FeatureContext;
  /** Defaults of the provider settings, applied over the defaults of config.ts. */
  readonly config?: Partial<ProviderConfig>;
  readonly token?: {
    /**
     * The grant_type values the feature answers at the token endpoint. The
     * token endpoint accepts them and discovery advertises them
     * (grant_types_supported).
     */
    readonly grants?: readonly string[];
  };
  readonly authorize?: {
    /**
     * Response modes the feature answers in. /consent restores the one the
     * authorization request asked for from the stored transaction.
     */
    readonly responseModes?: readonly AuthorizationResponseModeHandler[];
    /**
     * Response types the feature answers besides code (OIDC Core 1.0 §3):
     * validate-request accepts them, discovery advertises them
     * (response_types_supported), and the issue-authorization-code step of
     * /authorize hands an authenticated request of one of them (prompt=none,
     * or SSO with prior consent) to the handler instead of issuing a code.
     */
    readonly responseTypes?: readonly AuthorizationResponseTypeHandler[];
  };
  /** Ways to sign in that the login page offers next to the password form. */
  readonly loginMethods?: readonly LoginMethod[];
  /** How the login page shows the loginMethods, matched to them by id. */
  readonly loginMethodViews?: readonly LoginMethodView[];
  /**
   * Headers of the CORS policy of the protected endpoints (the token endpoint,
   * UserInfo and the routes with cors: 'protected'), besides the provider's
   * own: request headers browser-based clients may send
   * (Access-Control-Allow-Headers) and response headers they may read
   * (Access-Control-Expose-Headers).
   */
  readonly cors?: {
    readonly allowHeaders?: readonly string[];
    readonly exposeHeaders?: readonly string[];
  };
  /** What the feature needs of the browser sessions (the session_id cookie, session.ts). */
  readonly session?: {
    /**
     * true: the provider puts sid into the ID Tokens it issues for a browser
     * session and records the clients the session logged into
     * (BrowserSessionStorage.addClient()), so the logout endpoint knows whom
     * to tell when it ends the session.
     */
    readonly identifiesSessions?: boolean;
    /**
     * Called for every successful authorization response of a browser
     * session (the authorization code, and the tokens of the Implicit and
     * Hybrid Flows, with or without the consent screen; never an error
     * response): what it returns is added to that response.
     */
    readonly authorizationResponse?: (input: SessionAuthorizationResponseInput) => Promise<Partial<AuthorizationResponseExtras>>;
    /**
     * Called after the logout endpoint deleted a browser session, with the
     * clients the session had logged into: a feature that notifies them does
     * it here.
     */
    readonly ended?: (deps: SessionEndedDependencies, input: SessionEndedInput) => Promise<SessionEndedResult>;
  };
}

/**
 * 機能の説明を受け取り、そのまま返す。
 *
 * 実行時には何もしない。
 * 引数が `Feature` の形であることは、TypeScript の型検査で確かめる。
 */
export function defineFeature<const F extends Feature>(feature: F): F {
  return feature;
}

/**
 * 機能が加えるルートを、機能の順に並べて返す。
 *
 * `app.ts` は、すべての OP にあるエンドポイントのあとに、これらのルートを組み込む。
 */
export function routesOf(features: readonly Feature[]): ScreenRoute[] {
  return features.flatMap((feature) => feature.routes ?? []);
}

/**
 * OP のメタデータに、機能が加える項目を足して返す。
 *
 * 機能の順に各機能の `discovery` を `issuer` と `config` で呼び、返った項目を重ねる。
 * 元の値と新しい値がどちらも配列なら、順序を保ったまま重複を除いてつなげ、それ以外は新しい値で置き換える。
 * 受け取った `metadata` は書き換えず、新しいオブジェクトを返す。
 */
export function discoveryOf(
  features: readonly Feature[],
  metadata: Record<string, unknown>,
  issuer: string,
  config: ProviderConfig,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...metadata };
  for (const feature of features) {
    for (const [name, value] of Object.entries(feature.discovery?.(issuer, config) ?? {})) {
      const current = merged[name];
      merged[name] = Array.isArray(current) && Array.isArray(value)
        ? [...new Set([...current, ...value])]
        : value;
    }
  }
  return merged;
}

/**
 * OP の依存に、機能が加える値を重ねて返す。
 *
 * 機能の順に `context` を読み、関数なら、そこまでに組み立てた依存を `input.deps` に入れて呼び、返った値を重ねる。
 * 後の機能が同じ名前の値を返すと、前の値は上書きされる。
 * 受け取った `input.deps` は書き換えず、新しいオブジェクトを返す。
 *
 * 返す型は、すべての機能の値が入った `ProviderDependencies` である。
 * 機能が自分で宣言した項目をフックで返していることまでは、ここでは確かめない。
 */
export async function applyContextOf(
  features: readonly Feature[],
  input: FeatureContextInput,
): Promise<ProviderDependencies> {
  let deps: BaseProviderDependencies = input.deps;
  for (const feature of features) {
    const context = feature.context;
    if (context === undefined) continue;
    const values = typeof context === 'function' ? await context({ ...input, deps }) : context;
    deps = { ...deps, ...values };
  }
  return deps as ProviderDependencies;
}

/**
 * 機能が加える設定の既定値を一つにまとめて返す。
 *
 * 機能の順に重ね、同じ項目は後の機能の値を使う。
 */
export function configOf(features: readonly Feature[]): Partial<ProviderConfig> {
  return Object.assign({}, ...features.map((feature) => feature.config ?? {}));
}

/**
 * 機能が受け付ける `grant_type` の値を重複なく返す。
 *
 * トークンエンドポイントで受け付けるグラントタイプを、機能の順に集める。
 */
export function tokenGrantsOf(features: readonly Feature[]): string[] {
  // 同じ `grant_type` は一度だけ並べる。
  // 二つの機能が同じ `grant_type` を受け付けることがあるからである（`token-exchange` と `id-jag` は、どちらもトークン交換の URN を読む）。
  return [...new Set(features.flatMap((feature) => feature.token?.grants ?? []))];
}

/**
 * 機能が加えるレスポンスモードのハンドラを返す。
 *
 * 認可エンドポイントで機能が応答に使うレスポンスモードを、機能の順に並べる。
 */
export function responseModesOf(features: readonly Feature[]): AuthorizationResponseModeHandler[] {
  return features.flatMap((feature) => feature.authorize?.responseModes ?? []);
}

/**
 * `code` 以外の `response_type` のハンドラを返す。
 *
 * 機能が加えるハンドラを、機能の順に並べる。
 */
export function responseTypesOf(features: readonly Feature[]): AuthorizationResponseTypeHandler[] {
  return features.flatMap((feature) => feature.authorize?.responseTypes ?? []);
}

/**
 * 保護されたエンドポイントの CORS に、機能が加えるヘッダーを返す。
 *
 * ブラウザのクライアントに送らせるリクエストヘッダー（`allowHeaders`）と、読ませるレスポンスヘッダー（`exposeHeaders`）を、機能の順に重複なく並べる。
 * どの機能もヘッダーを挙げなければ、どちらも空の配列である。
 *
 * @spec OAuth 2.1 §4.2
 */
export function corsHeadersOf(features: readonly Feature[]): { allowHeaders: string[]; exposeHeaders: string[] } {
  return {
    allowHeaders: [...new Set(features.flatMap((feature) => feature.cors?.allowHeaders ?? []))],
    exposeHeaders: [...new Set(features.flatMap((feature) => feature.cors?.exposeHeaders ?? []))],
  };
}

/**
 * 機能が加えるログイン方法を返す。
 *
 * ログイン画面で、パスワードのフォームのほかに示すログイン方法を、機能の順に並べる。
 */
export function loginMethodsOf(features: readonly Feature[]): LoginMethod[] {
  return features.flatMap((feature) => feature.loginMethods ?? []);
}

/**
 * 機能が加えるログイン方法の描画を返す。
 *
 * ログイン画面は、ログイン方法が返した値を、`id` が同じ描画で表示する。
 */
export function loginMethodViewsOf(features: readonly Feature[]): LoginMethodView[] {
  return features.flatMap((feature) => feature.loginMethodViews ?? []);
}

/**
 * 機能のどれかがブラウザのセッションをクライアントに示すなら `true` を返す。
 *
 * `true` のとき、OP はブラウザのセッションで発行する ID トークンに `sid` を入れ、そのセッションでログインしたクライアントを記録する。
 * どの機能も `session.identifiesSessions` を `true` にしなければ `false` を返し、ID トークンもストアの中身も、この機能のない OP と同じになる。
 *
 * @spec OIDC Front-Channel Logout 1.0 §3
 * @spec OIDC Back-Channel Logout 1.0 §2.1
 */
export function identifiesSessionsOf(features: readonly Feature[]): boolean {
  return features.some((feature) => feature.session?.identifiesSessions === true);
}

/**
 * 成功の認可レスポンスに機能が足すパラメーターと Cookie を、機能の `session.authorizationResponse` を機能の順に呼んで返す。
 *
 * 前の機能が終わってから次の機能を呼ぶ。
 * パラメーターは機能の順に重ね、同じ名前は後の機能の値を使う。
 * Cookie は機能の順につなぐ。
 * どの機能もフックを持たなければ、空のパラメーターと空の配列を返す。
 * 機能のフックが投げたエラーは、そのまま呼び出し側へ投げる。
 *
 * @spec OpenID Connect Session Management 1.0 §2
 */
export async function authorizationResponseExtrasOf(
  features: readonly Feature[],
  input: SessionAuthorizationResponseInput,
): Promise<AuthorizationResponseExtras> {
  const parameters: Record<string, string> = {};
  const cookies: string[] = [];
  for (const feature of features) {
    const authorizationResponse = feature.session?.authorizationResponse;
    if (authorizationResponse === undefined) continue;
    const extras = await authorizationResponse(input);
    Object.assign(parameters, extras.parameters);
    cookies.push(...(extras.cookies ?? []));
  }
  return { parameters, cookies };
}

/**
 * ログアウトのエンドポイントがブラウザのセッションを削除した後に、機能の `session.ended` を呼び、返った値をつないで返す。
 *
 * 機能の順に一つずつ呼び、前の機能が終わってから次の機能を呼ぶ。
 * 返すのは、応答に付ける `Set-Cookie` の値（`cookies`）と、ログアウトの画面が iframe で開く URI（`frontchannelLogoutUris`）で、どちらも機能の順に並べる。
 * どの機能も `ended` を持たなければ、どちらも空の配列を返す。
 * 機能の `ended` が投げたエラーは、そのまま呼び出し側へ投げる。
 *
 * @spec OIDC Back-Channel Logout 1.0 §2.3
 * @spec OIDC Front-Channel Logout 1.0 §3
 */
export async function sessionEndedOf(
  features: readonly Feature[],
  deps: SessionEndedDependencies,
  input: SessionEndedInput,
): Promise<{ cookies: string[]; frontchannelLogoutUris: string[] }> {
  const cookies: string[] = [];
  const frontchannelLogoutUris: string[] = [];
  for (const feature of features) {
    const ended = feature.session?.ended;
    if (ended === undefined) continue;
    const result = await ended(deps, input);
    cookies.push(...(result.cookies ?? []));
    frontchannelLogoutUris.push(...(result.frontchannelLogoutUris ?? []));
  }
  return { cookies, frontchannelLogoutUris };
}
