/**
 * The assembly of the provider: its options, its routes, and the function
 * that answers a request of a route (createProvider()).
 *
 * Nothing here belongs to a framework. The file of the framework
 * (hono.ts, express.ts or fastify.ts) registers the paths of Provider.routes,
 * hands each request to Provider.handle(), and sends the answer. To run the
 * provider on another framework, write that one file for it and leave the rest
 * as it is.
 */
import {
  assertHasRs256Key,
  assertKeyStrength,
  assertKidStrategyConsistent,
  type AcrResolver,
  type ClientKeyResolver,
  type ClientResolver,
  type ConsentResolver,
  type JwkSet,
  type SigningKey,
  type SigningKeyProvider,
  type TokenClientResolver,
} from './core/index.js';
import { createProviderConfig, type ProviderConfig } from './config.js';
import type { CorsOrigins } from './cors.js';
import type { BaseProviderDependencies, ProviderDependencies } from './dependencies.js';
import type { ProviderEdge, ProviderStoresFactory, SessionRequestInputOption } from './edge.js';
import {
  createClientKeyResolver,
  createClientResolver,
  createDatabase,
  createProviderStores,
} from './db/index.js';
import { authorizeRoute } from './endpoints/authorize/page.js';
import { consentRoute } from './endpoints/consent/page.js';
import { discoveryRoute } from './endpoints/discovery/pipeline.js';
import { jwksRoute } from './endpoints/jwks/pipeline.js';
import { loginRoute } from './endpoints/login/page.js';
import { serveRoute } from './endpoints/serve.js';
import { tokenRoute } from './endpoints/token/pipeline.js';
import { userinfoRoute } from './endpoints/userinfo/pipeline.js';
import { features } from './features/enabled.js';
import { applyContextOf, routesOf } from './features/feature.js';
import type { ProviderRequest, ProviderResponse } from './http.js';
import type { ScreenRoute } from './pages/screen.js';
import { createStoreResolvers } from './resolvers.js';
import type { ProviderSessionResolver } from './session.js';
import type { ProviderStores } from './store.js';
import { createViews, type Views } from './views.js';

/**
 * The options of createProvider() and applyOidc(). A feature adds the options it
 * takes to this interface from its directory (`declare module '../../app.js'`)
 * and reads them in its context hook.
 */
export interface OidcProviderOptions {
  config?: Partial<ProviderConfig>;
  /**
   * Primary signing key provider. getSigningKeys() returns the registered
   * keys: the first one signs access tokens (JWT format), and every one is
   * published at the JWKS endpoint, so keep a rotated-out key after the new one
   * until the tokens it signed expire. Also used for ID Token / UserInfo
   * signing when their dedicated providers are not configured.
   * Must load keys from your secret store (env var, KV, D1, etc.).
   * Use createCachedSigningKeyProvider() to refresh the keys periodically.
   */
  signingKeyProvider: SigningKeyProvider;
  /**
   * Optional ID Token signing key provider.
   * If omitted, signingKeyProvider is used.
   * Useful when id_token_signed_response_alg differs from the access token
   * algorithm, or when you want to rotate ID Token keys independently.
   */
  idTokenSigningKeyProvider?: SigningKeyProvider;
  /**
   * Optional UserInfo JWT signing key provider.
   * If omitted, signingKeyProvider is used.
   * Useful when userinfo_signed_response_alg differs from other signing keys
   * (OIDC Core 1.0 Section 5.3.2).
   */
  userinfoSigningKeyProvider?: SigningKeyProvider;
  /** Clients to use instead of the clients of db/ (registerClient() in db/clients.ts). */
  clientResolver?: ClientResolver;
  tokenClientResolver?: TokenClientResolver;
  /**
   * The public keys each client registered, one purpose at a time
   * (ClientKeyResolver in core). The OP verifies signed Request Objects with
   * the keys of request_object.
   * Defaults to the keys registerClient() put into db/, read for each request.
   * Either way, a client that registered a jwksUri gets the keys of its
   * jwks_uri for the purposes of config.clientJwksUriPurposes
   * (client-jwks-uri.ts), and this resolver answers for every other client
   * and purpose.
   */
  clientKeyResolver?: ClientKeyResolver;
  /**
   * The fetch the OP sends its requests to URLs a client registered or sent
   * with: the jwks_uri of the clients (RFC 7591 §2, client-jwks-uri.ts), and
   * the request_uri of an authorization request (OIDC Core 1.0 §6.2, the
   * request-object feature). Defaults to globalThis.fetch. Pass a fetch that
   * goes through an egress proxy to keep the fetches away from the networks
   * of the OP: the destination checks see the host of a URL, not the
   * addresses its name resolves to.
   */
  outboundFetch?: typeof fetch;
  /**
   * Session resolver used for SSO / prompt=none / max_age
   * (OIDC Core 1.0 Section 3.1.2.1 / 3.1.2.3). It takes the values the edge
   * took out of the request (SessionRequestInput, session.ts: the Cookie
   * header and what the app added), not the request itself.
   * Defaults to the cookie-based browser session resolver in resolvers.ts.
   */
  sessionResolver?: ProviderSessionResolver;
  /**
   * Takes the members an app added to SessionRequestInput (session.ts) out of
   * the request, for the session resolver. Not needed until a member is
   * added; from then on the type of createProvider() / applyOidc() requires it
   * (SessionRequestInputOption, edge.ts). The Cookie header is always passed
   * to the resolver, without this function.
   */
  customSessionRequestInputOf?: ProviderEdge['customSessionRequestInputOf'];
  /**
   * Consent resolver used by prompt=none to confirm prior consent without UI
   * (OIDC Core 1.0 Section 3.1.2.1).
   * Defaults to the consent store resolver in resolvers.ts.
   */
  consentResolver?: ConsentResolver;
  /** Stores to use instead of db/: the stores on the database createDatabase() (db/) returns for each request. */
  storage?: ProviderStores | ProviderStoresFactory;
  /**
   * acr / amr of the tokens (OIDC Core 1.0 §2 / §3.1.2.1 / RFC 9068 §2.2.1):
   * return the acr / amr your login satisfied for the acr values the client
   * requested. The ID Token carries both and the access token the acr.
   * Omit it to put the most preferred requested acr value (acr_values) into
   * both tokens, without amr (the resolve-acr-amr step of endpoints/token/).
   */
  acrResolver?: AcrResolver;
  /**
   * JWKS provider used to verify id_token_hint (OIDC Core 1.0 §3.1.2.2).
   * Omit to use the OP's own ID Token signing keys by default, so an ID Token
   * the OP issued can be presented back as id_token_hint without extra wiring.
   * Override only when hints are signed by a different key set.
   */
  jwksProvider?: () => Promise<JwkSet> | JwkSet;
  /**
   * CORS で許可する origin。
   * - 未指定: '*' (=ワイルドカード)
   * - 文字列または配列: そのオリジンだけを許可する
   *
   * Token / UserInfo など、ルートの cors が protected のエンドポイントに適用される（cors.ts）。
   * browser-based クライアントで Authorization ヘッダや form body を使う場合は許可必須 (OAuth 2.1 §4.2)。
   * Discovery / JWKS は仕様上常に '*' 固定 (OIDC Discovery / RFC 8414 で公開資産扱い)。
   */
  corsOrigins?: CorsOrigins;
  /**
   * Custom UI for the login / consent / error pages, and for the screens of
   * the features. Provide any subset; omitted pages fall back to the default
   * views. Inject your own UI here instead of editing views.tsx.
   */
  views?: Partial<Views>;
}

/**
 * The argument of createProvider() and applyOidc(): the options, with
 * customSessionRequestInputOf required once the app has added a member to
 * SessionRequestInput (session.ts).
 */
export type OidcProviderAppOptions = OidcProviderOptions & SessionRequestInputOption;

/**
 * 署名鍵の集合を検証し、使えない集合なら例外を投げる。
 *
 * 次のどれかに当てはまると `Error` を投げる。
 * - 鍵が一つもない。
 * - 強度の足りない鍵がある（鍵長が 2048 ビット未満の RSA の鍵、楕円曲線が P-256、P-384、P-521 のどれでもない EC の鍵、RSA と EC 以外の鍵）。
 * - 鍵が二つ以上あるのに、`kid` が空の鍵か、`kid` が重複する鍵がある（RFC 7517 §4.5）。
 * - `requireRs256` が `true` なのに、RS256 の鍵がない（OIDC Core 1.0 §15.1）。
 *
 * @spec OIDC Core 1.0 §10.1
 */
export function validateSigningKeySet(
  keys: readonly SigningKey[],
  requireRs256 = false,
): void {
  // 鍵が一つもなければ投げる。
  // 新しいトークンには集合の最初の鍵で署名するので、鍵が少なくとも一つ要る。
  if (keys.length === 0) {
    throw new Error('Signing key set must contain at least one key');
  }
  assertKeyStrength(keys);
  assertKidStrategyConsistent(keys);
  if (requireRs256) {
    assertHasRs256Key(keys.map((key) => key.privateKey));
  }
}

/** The routes every provider has. The features add theirs (routesOf(features)). */
const baseRoutes: readonly ScreenRoute[] = [
  authorizeRoute,
  tokenRoute,
  userinfoRoute,
  jwksRoute,
  discoveryRoute,
  loginRoute,
  consentRoute,
];

/** The provider, ready to be put on a framework. */
export interface Provider {
  /** The paths the framework has to register, each for every HTTP method. */
  readonly routes: readonly ScreenRoute[];
  /** Answers a request whose path is the one of the route. */
  handle(route: ScreenRoute, request: ProviderRequest): Promise<ProviderResponse>;
}

/**
 * オプションから OP を組み立てて返す。
 *
 * 返す値はフレームワークを知らない。
 * これを呼ぶのは、フレームワーク専用のファイル（`hono.ts` など）だけである。
 * そのファイルは、`routes` のパスをすべての HTTP メソッドで登録し、届いたリクエストを `ProviderRequest` にして `handle()` に渡し、返った `ProviderResponse` を送る。
 *
 * `routes` には、すべての OP にあるエンドポイント（`/authorize`、`/token` など）のあとに、`features/enabled.ts` の機能が加えるエンドポイントを並べる。
 * `handle()` は、CORS、HTTP メソッドの検査、依存の組み立て、エンドポイントの処理を順に行う（`serveRoute()`）。
 */
export function createProvider(options: OidcProviderAppOptions): Provider {
  const edge = createProviderEdge(options);
  // 既定のビューを、オプションで渡された画面（ログイン、同意、エラー、機能の画面）で上書きする。
  const views = createViews(options.views);
  return {
    routes: [...baseRoutes, ...routesOf(features)],
    handle: (route, request) =>
      serveRoute(route, request, {
        corsOrigins: options.corsOrigins ?? '*',
        inputOf: async () => {
          const deps = await dependenciesFor(options, request);
          return deps && { request, deps, edge, views };
        },
      }),
  };
}

/** The registered signing key sets of the provider, by what they sign. */
export interface ProviderSigningKeys {
  signingKeys: SigningKey[];
  idTokenSigningKeys: SigningKey[];
  userinfoSigningKeys: SigningKey[];
}

/**
 * The values of a request that need the execution environment (the database
 * connection of db/, the `storage` option), which the edge builds and hands
 * to createProviderDependencies().
 */
export interface ProviderRuntime extends ProviderSigningKeys {
  /** The stores of the request: the `storage` option, or the stores of db/. */
  stores: ProviderStores;
  /** The registered clients: the `clientResolver` option, or the clients of db/. */
  clientResolver: ClientResolver;
  /** The public keys of the clients: the `clientKeyResolver` option, or the keys of db/. */
  clientKeyResolver: ClientKeyResolver;
}

/**
 * 用途ごとの署名鍵の集合を読み込み、検証して返す。
 *
 * 返すのは、汎用（`signingKeys`）、ID トークン用（`idTokenSigningKeys`）、UserInfo 用（`userinfoSigningKeys`）の三つの集合である。
 * 用途ごとのプロバイダが渡されていなければ、代わりに `signingKeyProvider` を使う。
 * プロバイダが投げたとき、または読み込んだ集合が `validateSigningKeySet()` の検証に通らないときは、その `Error` がそのまま伝わる。
 *
 * @spec OIDC Core 1.0 §10.1
 */
export async function loadSigningKeys(options: OidcProviderOptions): Promise<ProviderSigningKeys> {
  // 各プロバイダは、登録した鍵の集合を返す。
  // 新しいトークンには集合の最初の鍵で署名し、すべての鍵を JWKS エンドポイントで公開するので、ローテーションで外した鍵や別のアルゴリズムの鍵の署名も検証できる。
  const signingKeys = await options.signingKeyProvider.getSigningKeys();
  // 用途ごとのプロバイダが渡されていなければ、代わりに `signingKeyProvider` を使う。
  const idProvider = options.idTokenSigningKeyProvider ?? options.signingKeyProvider;
  const idTokenSigningKeys = await idProvider.getSigningKeys();
  const uiProvider = options.userinfoSigningKeyProvider ?? options.signingKeyProvider;
  const userinfoSigningKeys = await uiProvider.getSigningKeys();
  validateSigningKeySet(signingKeys);
  validateSigningKeySet(idTokenSigningKeys, true);
  validateSigningKeySet(userinfoSigningKeys);
  return { signingKeys, idTokenSigningKeys, userinfoSigningKeys };
}

/**
 * OP の依存を一つのオブジェクトに組み立てて返す。
 *
 * 入れるのは、設定、用途ごとの署名鍵の集合、ストア、ストアの上に作ったリゾルバ、クライアントのリゾルバ、各機能の `context` フックが返す値などである。
 * オプションでリゾルバが渡されていれば、既定のものの代わりにそれを使う。
 * クライアントの鍵のリゾルバはそのまま入れ、`jwks_uri` の扱いはエンドポイントが呼ぶ `getClientKeyResolver()` に置く。
 * 既定の認証と ID トークンの検証鍵も、使う側で型のあるストアと署名鍵から読む。
 *
 * 実行環境の値が要るもの（署名鍵、ストア、`db/` のクライアント）は `runtime` で受け取るので、この関数はリクエストを読まない。
 * ビューは画面の部品なので、ここには入れない。
 */
export async function createProviderDependencies(
  options: OidcProviderOptions,
  runtime: ProviderRuntime,
): Promise<ProviderDependencies> {
  const { stores, clientResolver } = runtime;
  const storeResolvers = createStoreResolvers(stores);

  const deps: BaseProviderDependencies = {
    // 用途ごとに、登録された鍵の集合を入れる。
    signingKeys: runtime.signingKeys,
    idTokenSigningKeys: runtime.idTokenSigningKeys,
    userinfoSigningKeys: runtime.userinfoSigningKeys,

    config: createProviderConfig(options.config),
    clientResolver,
    // `tokenClientResolver` が渡されていなければ、`clientResolver` をクライアント認証にも使う。
    // `db/` のリゾルバは両方のインターフェースを満たす。`clientResolver` だけを渡すアプリも、認証に使う情報を含むクライアントを返す。
    tokenClientResolver: options.tokenClientResolver ?? (clientResolver as ClientResolver & TokenClientResolver),
    clientKeyResolver: runtime.clientKeyResolver,
    outboundFetch: options.outboundFetch,
    stores,
    transactionStore: stores.transactionStore,
    authCodeStore: stores.authCodeStore,
    accessTokenStore: stores.accessTokenStore,
    refreshTokenStore: stores.refreshTokenStore,
    authSessionStore: stores.authSessionStore,
    browserSessionStore: stores.browserSessionStore,
    userStore: stores.userStore,
    // private_key_jwt のクライアントアサーションの使用済みの `jti`（client-auth.ts。OIDC Core 1.0 §9）。
    clientAssertionJtiStore: stores.clientAssertionJtiStore,
    authCodeResolver: storeResolvers.authorizationCodeResolver,
    accessTokenResolver: storeResolvers.accessTokenResolver,
    userClaimsResolver: storeResolvers.userClaimsResolver,
    refreshTokenResolver: storeResolvers.refreshTokenResolver,
    authenticationSessionResolver: storeResolvers.authenticationSessionResolver,

    // `acrResolver` が渡されていれば入れる。
    // 渡されていなければ、トークンエンドポイントは、要求された `acr_values` のうち最も優先されるものをトークンに入れる。
    ...(options.acrResolver ? { acrResolver: options.acrResolver } : {}),
    // `id_token_hint` を検証する JWKS のプロバイダを入れる。
    // 渡されていなければ OP 自身の ID トークンの署名鍵を使うので、OP が発行した ID トークンを `id_token_hint` として検証できる（OIDC Core 1.0 §3.1.2.2）。
    jwksProvider: options.jwksProvider,
    // セッションと同意のリゾルバを入れる。
    // 渡されていなければ、Cookie のセッションとストアの同意を読む既定のリゾルバを使うので、設定しなくても `prompt=none`、`max_age`、SSO が動く（OIDC Core 1.0 §3.1.2.1、§3.1.2.3）。
    sessionResolver: options.sessionResolver ?? storeResolvers.sessionResolver,
    consentResolver: options.consentResolver ?? storeResolvers.consentResolver,
  };

  // 各機能が自分のステップのために加える値を、`features/enabled.ts` の順に重ねる。
  return applyContextOf(features, { deps, options, stores });
}

/**
 * 縁に置く値（`edge.ts` の `ProviderEdge`）を、オプションから組み立てて返す。
 *
 * `customSessionRequestInputOf` は、オプションで渡されていればそれを使う。
 * 渡されていなければ、空のオブジェクトを返す関数を使う。
 * アプリが `SessionRequestInput` に値を足していないあいだは、取り出す値がないためである。
 */
export function createProviderEdge(options: Pick<OidcProviderOptions, 'customSessionRequestInputOf'>): ProviderEdge {
  return { customSessionRequestInputOf: options.customSessionRequestInputOf ?? emptySessionRequestInput };
}

/**
 * アプリが `SessionRequestInput` に足した値がないときの、空の値を返す。
 *
 * 型の上では、足した値があるときは `customSessionRequestInputOf` が必須になる（`edge.ts` の `SessionRequestInputOption`）ので、この関数は足した値がないときにだけ使われる。
 */
function emptySessionRequestInput(): ReturnType<ProviderEdge['customSessionRequestInputOf']> {
  return {} as ReturnType<ProviderEdge['customSessionRequestInputOf']>;
}

/**
 * 一つのリクエストの OP の依存を組み立てて返し、署名鍵を使えなければ `undefined` を返す。
 *
 * ストアとクライアントのリゾルバは、オプションで渡されていればそれを、なければリクエストのデータベース（`db/`）のものを使い、`createProviderDependencies()` に渡す。
 *
 * 署名鍵を読み込めないとき、または読み込んだ集合が `validateSigningKeySet()` の検証に通らないときは `undefined` を返す。
 * 鍵を使わないエンドポイントも、そのときは処理を始めない。
 * それ以外の失敗（データベースの接続や、機能の `context` フックが投げたときなど）は、そのまま伝わる。
 */
async function dependenciesFor(
  options: OidcProviderOptions,
  request: ProviderRequest,
): Promise<ProviderDependencies | undefined> {
  let signingKeys: ProviderSigningKeys;
  try {
    signingKeys = await loadSigningKeys(options);
  } catch {
    return undefined;
  }
  const stores = await resolveProviderStores(options.storage, request);
  return createProviderDependencies(options, {
    ...signingKeys,
    stores,
    clientResolver: options.clientResolver ?? createClientResolver(createDatabase(request)),
    clientKeyResolver: options.clientKeyResolver ?? createClientKeyResolver(createDatabase(request)),
  });
}

/**
 * リクエストで使うストアを返す。
 *
 * `storage` オプションがストアそのものならそれを返し、関数ならリクエストを渡して呼んだ結果を返す。
 * オプションがなければ、`createDatabase()` でリクエストのデータベースを作り、その上に `db/` のストアを作って返す。
 */
async function resolveProviderStores(
  storage: OidcProviderOptions['storage'],
  request: ProviderRequest,
): Promise<ProviderStores> {
  if (!storage) return createProviderStores(createDatabase(request));
  return typeof storage === 'function' ? storage(request) : storage;
}
