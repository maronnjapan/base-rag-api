import { defineFeature } from '../feature.js';
import { authorizationServerMetadataRoute } from './endpoints/authorization-server-metadata/pipeline.js';

/**
 * OAuth 2.0 Authorization Server Metadata (RFC 8414): GET
 * /.well-known/oauth-authorization-server, the same document as
 * /.well-known/openid-configuration, for every origin (CORS '*').
 */
export const oauthAuthorizationServerMetadata = defineFeature({
  id: 'oauth-authorization-server-metadata',
  routes: [authorizationServerMetadataRoute],
});
