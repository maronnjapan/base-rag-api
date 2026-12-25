/**
 * EXTENSION (dpop) — the dependency the dpop feature adds for its own steps
 * (the context hook of feature.ts returns it).
 */
export {};

declare module '../../dependencies.js' {
  interface ProviderDependencies {
    /**
     * The secret the DPoP nonces of this OP are signed with
     * (OidcProviderOptions.dpopNonceSecret of config.ts). undefined makes
     * each instance use a random key of its own (nonce.ts).
     */
    dpopNonceSecret: string | undefined;
  }
}
