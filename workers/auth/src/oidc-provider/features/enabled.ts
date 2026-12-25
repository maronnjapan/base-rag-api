/**
 * The features of this provider, in the order their hooks apply.
 *
 * `maronn-oidc generate` writes this file with the features of --enable /
 * --disable, one import and one entry each. To remove a feature by hand,
 * delete its line in both places, its directory under features/, the owner
 * blocks that name it in the pipelines (with their imports) and the lines of
 * its steps in the endpoint.ts files (with the edges to and from them).
 */
import type { Feature } from './feature.js';
import { pkce } from './pkce/feature.js';
import { refreshToken } from './refresh-token/feature.js';
import { clientCredentials } from './client-credentials/feature.js';
import { revocation } from './revocation/feature.js';
import { oauthAuthorizationServerMetadata } from './oauth-authorization-server-metadata/feature.js';
import { par } from './par/feature.js';
import { dpop } from './dpop/feature.js';
import { mtls } from './mtls/feature.js';

export const features: readonly Feature[] = [
  pkce,
  refreshToken,
  clientCredentials,
  revocation,
  oauthAuthorizationServerMetadata,
  par,
  dpop,
  mtls,
];
