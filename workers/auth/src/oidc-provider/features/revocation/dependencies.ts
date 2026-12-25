/**
 * The dependency the revocation feature adds for its own steps (the context
 * hook of feature.ts returns it, from resolvers.ts).
 */
import type { RevocationTokenResolvers } from '../../core/index.js';

declare module '../../dependencies.js' {
  interface ProviderDependencies {
    /** Finds and revokes the presented token on the stores of the request. */
    revocationResolvers: RevocationTokenResolvers;
  }
}
