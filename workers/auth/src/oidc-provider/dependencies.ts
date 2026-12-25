/**
 * The dependencies of the provider: what the steps, the functions below them
 * and the features use besides the values of the request itself.
 *
 * The provider builds one object of this type for a request (app.ts, or
 * provider.ts in the Next.js output) and hands it to the functions that run
 * the steps. A step or a helper declares the part it
 * uses with `Pick`:
 *
 *   export async function selectTokenSigningKeys(
 *     deps: Pick<ProviderDependencies, 'tokenClientResolver' | 'signingKeys' | 'idTokenSigningKeys'>,
 *     authenticatedClientId: string,
 *   ) { … }
 *
 * so its signature says what it reads, the compiler checks it, and a test
 * passes only those values. Nothing here knows the framework: no request
 * context, no Request, no Response. The views (views.tsx) are parts of the
 * screens and stay at the edge.
 *
 * A feature adds the values of its own steps from its directory
 * (`declare module '../../dependencies.js'` in features/<id>/dependencies.ts)
 * and returns them from its context hook (features/feature.ts).
 */
import type {
  AccessTokenResolver,
  AcrResolver,
  AuthenticationSessionResolver,
  AuthorizationCodeResolver,
  ClientKeyResolver,
  ClientResolver,
  ConsentResolver,
  JwkSet,
  RefreshTokenResolver,
  SigningKey,
  TokenClientResolver,
  UserClaimsResolver,
} from './core/index.js';
import type { ProviderConfig } from './config.js';
import type { GrantAwareConsentResolver } from './resolvers.js';
import type { ProviderSessionResolver } from './session.js';
import type {
  AccessTokenStorage,
  AuthSessionStorage,
  AuthorizationCodeStorage,
  BrowserSessionStorage,
  ClientAssertionJtiStorage,
  ProviderStores,
  RefreshTokenStorage,
  TransactionStorage,
  UserStorage,
} from './store.js';

/**
 * The dependencies every provider has, whatever its features. A context hook
 * of a feature reads these (FeatureContextInput of features/feature.ts): the
 * values of the features after it are not there yet.
 */
export interface BaseProviderDependencies {
  /** The settings of the provider (config.ts), the defaults of the features included. */
  config: ProviderConfig;
  /**
   * The registered general-purpose signing keys. The first one signs new
   * access tokens, and every one is published at the JWKS endpoint.
   */
  signingKeys: SigningKey[];
  /** The registered ID Token signing keys; one of them is an RS256 key (OIDC Core 1.0 §15.1). */
  idTokenSigningKeys: SigningKey[];
  /** The registered UserInfo response signing keys (OIDC Core 1.0 §5.3.2). */
  userinfoSigningKeys: SigningKey[];
  /** The registered clients, as the authorization endpoint reads them. */
  clientResolver: ClientResolver;
  /** The registered clients, as the endpoints that authenticate a client read them. */
  tokenClientResolver: TokenClientResolver;
  /**
   * The public keys each client registered, without its jwks_uri: an endpoint
   * calls getClientKeyResolver() (client-jwks-uri.ts) to read those too.
   */
  clientKeyResolver: ClientKeyResolver;
  /** The fetch for URLs a client registered or sent; undefined uses globalThis.fetch. */
  outboundFetch: typeof fetch | undefined;
  /** Every store of the request, on one backend. */
  stores: ProviderStores;
  transactionStore: TransactionStorage;
  authCodeStore: AuthorizationCodeStorage;
  accessTokenStore: AccessTokenStorage;
  refreshTokenStore: RefreshTokenStorage;
  authSessionStore: AuthSessionStorage;
  browserSessionStore: BrowserSessionStorage;
  userStore: UserStorage;
  /** The used `jti` values of private_key_jwt client assertions (client-auth.ts, OIDC Core 1.0 §9). */
  clientAssertionJtiStore: ClientAssertionJtiStorage;
  authCodeResolver: AuthorizationCodeResolver;
  accessTokenResolver: AccessTokenResolver;
  userClaimsResolver: UserClaimsResolver;
  refreshTokenResolver: RefreshTokenResolver;
  authenticationSessionResolver: AuthenticationSessionResolver;
  /**
   * acr / amr of the tokens (OIDC Core 1.0 §2 / §3.1.2.1). Absent when the
   * application passed none: the tokens then carry the most preferred
   * requested acr value, without amr.
   */
  acrResolver?: AcrResolver;
  /**
   * The JWK Set that verifies id_token_hint (OIDC Core 1.0 §3.1.2.2).
   * undefined uses the ID Token signing keys of the OP (id-token-hint-jwks.ts).
   */
  jwksProvider: (() => Promise<JwkSet> | JwkSet) | undefined;
  /** Finds the OP session of a browser, for SSO, prompt=none and max_age. */
  sessionResolver: ProviderSessionResolver;
  /**
   * Prior consent, for prompt=none and SSO. A resolver that also records the
   * grants issued under a consent (GrantAwareConsentResolver, the default
   * one of resolvers.ts) has recordGrant().
   */
  consentResolver: ConsentResolver & Partial<Pick<GrantAwareConsentResolver, 'recordGrant'>>;
}

/**
 * Every dependency of the provider: those of every provider, and the ones
 * the enabled features add to this interface from their directories.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface ProviderDependencies extends BaseProviderDependencies {}
