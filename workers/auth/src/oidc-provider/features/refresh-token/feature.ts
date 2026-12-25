import { defineFeature } from '../feature.js';
import './config.js';

/**
 * Refresh tokens (OAuth 2.1 §4.3 / §6, OIDC Core 1.0 §11 / §12).
 *
 * The token endpoint accepts the refresh_token grant, and issues, rotates and
 * revokes refresh tokens in the blocks of endpoints/token/pipeline.ts that
 * name this feature. offline_access is advertised, and the authorization
 * endpoint grants it (with prompt=consent) only because this feature answers
 * the refresh_token grant. Without the feature the grant is rejected with
 * unsupported_grant_type and offline_access is never granted.
 * With refreshTokenRotationEnabled (./config.ts) false, the refresh_token
 * grant issues no new refresh token and leaves the presented one usable.
 */
export const refreshToken = defineFeature({
  id: 'refresh-token',
  // OAuth 2.1 §4.3.1: every refresh replaces the refresh token, and the reuse
  // of a replaced one revokes the grant (RFC 9700 §4.14.2).
  config: { refreshTokenRotationEnabled: true },
  token: { grants: ['refresh_token'] },
  // OIDC Core 1.0 §11: offline_access is advertised so relying parties (and the
  // OIDF Conformance Suite's oidcc-refresh-token module) know they may request
  // refresh tokens via 'scope=openid offline_access' with prompt=consent.
  // It is a refresh-token request scope, not a claim scope, so no matching
  // entry is added to claims_supported.
  discovery: () => ({ scopes_supported: ['offline_access'] }),
});
