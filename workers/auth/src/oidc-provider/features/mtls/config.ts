/**
 * EXTENSION (mtls): the client metadata of OAuth 2.0 Mutual-TLS (RFC 8705),
 * added to RegisteredClient (config.ts).
 *
 * The feature has no setting of its own. The aliases of the endpoints for
 * clients of mutual TLS are mtlsEndpointAliases of ProviderConfig
 * (config.ts): the feature publishes them (feature.ts).
 *
 * A client that authenticates with its client certificate registers the
 * method in tokenEndpointAuthMethods of RegisteredClient (config.ts):
 * self_signed_tls_client_auth (RFC 8705 §2.2), with its certificates in the
 * x5c of its keys of the self_signed_tls_client_auth purpose
 * (ClientRegistration.keys, RFC 7517 §4.7) or of the keys of its jwksUri.
 * client-auth.ts compares the certificate of a request with them.
 *
 * A client that authenticates with a certificate a certificate authority
 * issued registers tls_client_auth (RFC 8705 §2.1) and exactly one of the
 * tlsClientAuthSan… members below: the subject alternative name the OP is to
 * expect in the certificate. subject.ts compares the certificate of a request
 * with it, once the reader of the certificate says its chain was validated
 * (readClientCertificate(), certificate.ts: false as generated).
 */
export {};

declare module '../../config.js' {
  interface RegisteredClient {
    /**
     * EXTENSION (mtls): the tls_client_certificate_bound_access_tokens client
     * metadata (RFC 8705 §3.4). true says the client uses certificate-bound
     * access tokens: the token endpoint binds every access token of the
     * client to the client certificate of the token request (cnf x5t#S256)
     * and rejects a token request of the client without a client certificate,
     * or with a DPoP header (invalid_request). When the client is a public
     * client (none), its refresh token is bound to the same certificate too
     * (RFC 8705 §4), and a refresh with it is accepted only with that
     * certificate (invalid_grant otherwise). Omitted means false: the
     * tokens of the client are not bound to a certificate, even when it
     * presents one. Do not set it together with dpopBoundAccessTokens: such a
     * client gets no token. The memory database keeps it with the client,
     * the SQL and key-value databases in the payload of the client. A client
     * registered through POST /register (dynamic-client-registration) has it
     * as tls_client_certificate_bound_access_tokens in registrationMetadata
     * instead.
     */
    tlsClientCertificateBoundAccessTokens?: boolean;
    /**
     * EXTENSION (mtls): the tls_client_auth_san_dns client metadata
     * (RFC 8705 §2.1.2): the dNSName subject alternative name expected in the
     * certificate of a client that authenticates with tls_client_auth, such
     * as 'client.example.com'. Compared as the same string, letter case
     * included. A client of tls_client_auth registers exactly one of the four
     * tlsClientAuthSan… members: with none, or with more than one, it does
     * not authenticate (invalid_client). The subject distinguished name
     * (tls_client_auth_subject_dn) is not supported. The memory database
     * keeps the member with the client, the SQL and key-value databases in
     * the payload of the client. A client registered through POST /register
     * (dynamic-client-registration) has it as tls_client_auth_san_dns in
     * registrationMetadata instead.
     */
    tlsClientAuthSanDns?: string;
    /**
     * EXTENSION (mtls): the tls_client_auth_san_uri client metadata
     * (RFC 8705 §2.1.2): the uniformResourceIdentifier subject alternative
     * name expected in the certificate, such as
     * 'https://client.example.com/id'. Compared as the same string. See
     * tlsClientAuthSanDns.
     */
    tlsClientAuthSanUri?: string;
    /**
     * EXTENSION (mtls): the tls_client_auth_san_ip client metadata
     * (RFC 8705 §2.1.2): the iPAddress subject alternative name expected in
     * the certificate, in dotted decimal notation for IPv4 ('192.0.2.10') or
     * colon-delimited hexadecimal for IPv6 ('2001:db8::1'). Compared in
     * binary, so another spelling of the same address is the same. See
     * tlsClientAuthSanDns.
     */
    tlsClientAuthSanIp?: string;
    /**
     * EXTENSION (mtls): the tls_client_auth_san_email client metadata
     * (RFC 8705 §2.1.2): the rfc822Name subject alternative name expected in
     * the certificate, such as 'client@example.com'. Compared as the same
     * string. See tlsClientAuthSanDns.
     */
    tlsClientAuthSanEmail?: string;
  }
}
