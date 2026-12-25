import { defineFeature } from '../feature.js';
import { publishedMtlsEndpointAliases } from '../../mtls-endpoint-aliases.js';
import { SELF_SIGNED_TLS_CLIENT_AUTH_METHOD, TLS_CLIENT_AUTH_METHOD } from './client-auth.js';
import './config.js';

/**
 * EXTENSION (mtls) — OAuth 2.0 Mutual-TLS Client Authentication and
 * Certificate-Bound Access Tokens (RFC 8705).
 * The OP does not terminate TLS and does not verify certificates: the TLS
 * terminating reverse proxy in front of it hands the client certificate of
 * the handshake over with each request, as generated in the Client-Cert
 * header of RFC 9440 (request.ts takes the header out, certificate.ts reads
 * it). Run the OP behind a trusted terminator that removes or overwrites the
 * Client-Cert header a client sent (RFC 9440 §4). Where the certificate
 * arrives another way, change mtlsRequestOf() (request.ts) and
 * readClientCertificate() (certificate.ts).
 * The endpoints that authenticate clients (the token endpoint, and the
 * endpoints of par, introspection, revocation, device-authorization-grant and
 * ciba) authenticate a client registered with the token_endpoint_auth_method
 * self_signed_tls_client_auth (RFC 8705 §2.2) by the client certificate of
 * its request: the [authenticate-mtls-…-client] block before
 * [authenticate-client] of each pipeline, whose steps are
 * steps/authenticate-mtls-*.ts, compares the certificate with the
 * certificates the client registered (the x5c of its keys of the
 * self_signed_tls_client_auth purpose, or of the keys of its jwks_uri;
 * client-auth.ts) and hands the result to [authenticate-client]. A request
 * that authenticates no other way and whose certificate matches none is
 * rejected by [authenticate-client] with invalid_client.
 * The same block authenticates a client registered with tls_client_auth
 * (RFC 8705 §2.1): a subject alternative name of the certificate (x509.ts)
 * is compared with the one the client registered (tlsClientAuthSanDns …,
 * ./config.ts; subject.ts), and only for a certificate whose chain the TLS
 * terminator validated (chainVerified of the certificate). The reader of the
 * Client-Cert header says false, so as generated tls_client_auth
 * authenticates no client: change readClientCertificate() (certificate.ts)
 * for a terminator that validates the chain. The subject distinguished name
 * (tls_client_auth_subject_dn) is not supported.
 * The token endpoint binds the access tokens of a client registered with
 * tlsClientCertificateBoundAccessTokens
 * (tls_client_certificate_bound_access_tokens, ./config.ts) to the client
 * certificate of the token request (the [bind-client-certificate] block of
 * endpoints/token/pipeline.ts, whose step is
 * steps/bind-client-certificate.ts): cnf x5t#S256 in the token and in its
 * stored record, token_type Bearer. The block rejects a token request of
 * such a client without a client certificate, or with a DPoP header
 * (invalid_request). The tokens of any other client are not bound to a
 * certificate, even when it presents one: the dpop feature decides their
 * binding as before.
 * When such a client is a public client (none), the block binds its refresh
 * token to the same certificate too (RFC 8705 §4): the stored record of the
 * refresh token keeps the cnf. The [validate-certificate-grant-binding] block
 * before it (steps/validate-certificate-grant-binding.ts) lets a refresh
 * token bound to a certificate be used only by a request that presents that
 * certificate: any other request is rejected with invalid_grant, and the
 * refresh token is not rotated. The refresh token of a confidential client
 * is not bound.
 * The UserInfo endpoint lets a certificate-bound token be used only with its
 * certificate (the [verify-certificate-bound-access-token] block of
 * endpoints/userinfo/pipeline.ts): any other request is answered with 401
 * invalid_token.
 * With dynamic-client-registration, the client registration endpoint
 * registers tls_client_certificate_bound_access_tokens (the
 * [validate-mtls-client-metadata] block of
 * features/dynamic-client-registration/endpoints/register/pipeline.ts, whose
 * step is steps/validate-mtls-client-metadata.ts) and rejects a registration
 * that sets it together with dpop_bound_access_tokens.
 * A registration that names self_signed_tls_client_auth or tls_client_auth
 * is accepted once the method is added to the tokenEndpointAuthMethods of
 * the settings of dynamic client registration
 * (features/dynamic-client-registration/config.ts). The same block registers
 * the subject of a client of tls_client_auth (exactly one of
 * tls_client_auth_san_dns, tls_client_auth_san_uri, tls_client_auth_san_ip
 * and tls_client_auth_san_email) and refuses a registration of such a client
 * with none, with more than one, or with tls_client_auth_subject_dn.
 * The feature advertises tls_client_certificate_bound_access_tokens, the
 * methods tls_client_auth and self_signed_tls_client_auth for the token endpoint
 * (token_endpoint_auth_methods_supported; the lists of the introspection and
 * revocation endpoints are left as their features publish them, although the
 * two endpoints authenticate the same way) and the aliases of the endpoints
 * for clients of mutual TLS (mtls_endpoint_aliases,
 * config.mtlsEndpointAliases, ../../mtls-endpoint-aliases.ts) in discovery.
 * The checks it calls are the modules of this directory (certificate.ts,
 * binding.ts and client-auth.ts), to be changed here when the policy changes.
 */
export const mtls = defineFeature({
  id: 'mtls',
  // RFC 8705 §3.3: the OP issues certificate-bound access tokens. §2.1.1 and
  // §2.2.1: the token endpoint authenticates clients with tls_client_auth and
  // self_signed_tls_client_auth, added to the methods the OP advertises
  // (token_endpoint_auth_methods_supported).
  // §5: the aliases of the endpoints a client of mutual TLS calls, left out
  // when the settings name none.
  discovery: (_issuer, config) => {
    const aliases = publishedMtlsEndpointAliases(config);
    return {
      tls_client_certificate_bound_access_tokens: true,
      token_endpoint_auth_methods_supported: [TLS_CLIENT_AUTH_METHOD, SELF_SIGNED_TLS_CLIENT_AUTH_METHOD],
      ...(Object.keys(aliases).length === 0 ? {} : { mtls_endpoint_aliases: aliases }),
    };
  },
});
