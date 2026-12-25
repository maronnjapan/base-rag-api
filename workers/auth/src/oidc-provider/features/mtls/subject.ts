/**
 * EXTENSION (mtls): the subject a client of tls_client_auth registered, and
 * its comparison with the certificate of a request (RFC 8705 §2.1).
 *
 * A client registered with tls_client_auth authenticates with a certificate a
 * certificate authority issued. It registers the one subject the OP is to
 * expect in the certificate, as a subject alternative name (RFC 8705 §2.1.2):
 * tls_client_auth_san_dns, tls_client_auth_san_uri, tls_client_auth_san_ip or
 * tls_client_auth_san_email (tlsClientAuthSanDns … of RegisteredClient,
 * config.ts). The subject distinguished name (tls_client_auth_subject_dn) is
 * not supported: a client that registered only that authenticates with no
 * certificate.
 *
 * The method relies on a validated certificate chain. The OP validates none:
 * it compares the subject only when the reader of the certificate says the
 * TLS terminator validated the chain (chainVerified of ClientCertificate,
 * certificate.ts). Enable trustVerifiedClientCert only after the terminator
 * validates the chain and replaces any client-supplied Client-Cert header.
 */
import type { TokenClientInfo } from '../../core/index.js';
import type { RegisteredClient } from '../../config.js';
import type { ClientCertificate } from './certificate.js';
import { readSubjectAlternativeNames, sameBytes, type SubjectAlternativeNames } from './x509.js';

/** The kinds of subject alternative name a client registers its subject as (RFC 8705 §2.1.2). */
export type CertificateSubjectKind = 'dns' | 'uri' | 'ip' | 'email';

/** The subject a client registered: the kind of subject alternative name, and the value expected in the certificate. */
export interface CertificateSubject {
  readonly kind: CertificateSubjectKind;
  readonly value: string;
}

/**
 * The subject of each kind: the member of RegisteredClient (config.ts) and
 * the name of the client metadata (RFC 8705 §2.1.2) it is registered with.
 */
export const CERTIFICATE_SUBJECT_METADATA = [
  { kind: 'dns', member: 'tlsClientAuthSanDns', metadata: 'tls_client_auth_san_dns' },
  { kind: 'uri', member: 'tlsClientAuthSanUri', metadata: 'tls_client_auth_san_uri' },
  { kind: 'ip', member: 'tlsClientAuthSanIp', metadata: 'tls_client_auth_san_ip' },
  { kind: 'email', member: 'tlsClientAuthSanEmail', metadata: 'tls_client_auth_san_email' },
] as const satisfies readonly { kind: CertificateSubjectKind; member: keyof RegisteredClient; metadata: string }[];

/**
 * 提示された証明書が、`tls_client_auth` のクライアントの登録した主体を持つかどうかを返す。
 *
 * 次の順に確かめ、どれかに当たれば `false` を返す。
 * - 証明書の `chainVerified` が `true` でない。この方式は検証済みのチェーンに頼るので（RFC 8705 §2.1）、TLS 終端がチェーンを検証したと伝えられた証明書だけを比べる。`certificatePolicy.trustVerifiedClientCert` は既定で `false` である
 * - クライアントが主体をちょうど一つ登録していない（{@link registeredCertificateSubjectOf}）
 * - 証明書の値が証明書そのもの（`der`）を持たない。SAN を読めない
 * - 証明書の SAN に、登録した主体と同じ項目が無い（{@link matchesRegisteredSubject}）
 *
 * @spec RFC 8705 §2.1
 * @spec RFC 8705 §2.1.2
 */
export function presentsRegisteredSubject(client: TokenClientInfo, certificate: ClientCertificate): boolean {
  if (certificate.chainVerified !== true) return false;
  const subject = registeredCertificateSubjectOf(client);
  if (subject === undefined || certificate.der === undefined) return false;
  return matchesRegisteredSubject(subject, readSubjectAlternativeNames(certificate.der));
}

/**
 * クライアントが登録した証明書の主体を返す。
 *
 * 主体は、4 種類の SAN のメタデータ（{@link CERTIFICATE_SUBJECT_METADATA}）のどれか一つで登録する。
 * 設定やデータベースに登録したクライアントは `RegisteredClient` のメンバー（`tlsClientAuthSanDns` など）で、動的クライアント登録のクライアントは `registrationMetadata` のメタデータ（`tls_client_auth_san_dns` など）で持つ。同じ種類を両方で持つときは、メンバーの値を使う。
 *
 * クライアントは主体をちょうど一つ使う（RFC 8705 §2.1.2 の MUST）。
 * 一つも登録していないとき、二つ以上の種類を登録しているとき、登録した値が空でない文字列でないときは `undefined` を返す（そのクライアントは `tls_client_auth` で認証できない）。
 * 主体の DN（`tls_client_auth_subject_dn`）は読まない。
 *
 * @spec RFC 8705 §2.1
 * @spec RFC 8705 §2.1.2
 */
export function registeredCertificateSubjectOf(client: TokenClientInfo): CertificateSubject | undefined {
  const registered = client as RegisteredClient & { registrationMetadata?: Readonly<Record<string, unknown>> };
  const subjects: { kind: CertificateSubjectKind; value: unknown }[] = [];
  for (const { kind, member, metadata } of CERTIFICATE_SUBJECT_METADATA) {
    const value: unknown = registered[member] ?? registered.registrationMetadata?.[metadata];
    if (value !== undefined && value !== null) subjects.push({ kind, value });
  }
  const [subject, ...others] = subjects;
  if (subject === undefined || others.length > 0) return undefined;
  return typeof subject.value === 'string' && subject.value !== '' ? { kind: subject.kind, value: subject.value } : undefined;
}

/**
 * 証明書の SAN に、登録した主体と同じ項目があるかどうかを返す。
 *
 * 登録した種類と同じ種類の項目だけを比べ、どれか一つが同じなら `true` を返す。
 * - `dns`、`uri`、`email`: 文字列が完全に同じときだけ同じとする。大文字と小文字の違いも、違う値として扱う。同じ文字列が別の種類の項目にあっても、同じとしない
 * - `ip`: 登録した文字列をバイト列に直し（{@link parseIpAddress}）、証明書の `iPAddress` のバイト列と比べる（RFC 8705 §2.1.2、RFC 5952 §8）。IPv6 の省略の仕方や大文字と小文字が違っても、同じアドレスなら同じとする。IP アドレスとして読めない登録は、どの項目とも同じとしない
 *
 * @spec RFC 8705 §2.1.2
 * @spec RFC 5952 §8
 */
export function matchesRegisteredSubject(subject: CertificateSubject, names: SubjectAlternativeNames): boolean {
  if (subject.kind === 'ip') {
    const address = parseIpAddress(subject.value);
    return address !== undefined && names.ip.some((entry) => sameBytes(entry, address));
  }
  return names[subject.kind].includes(subject.value);
}

/**
 * IP アドレスの文字列を、バイト列（IPv4 は 4 バイト、IPv6 は 16 バイト）に直して返す。
 *
 * コロンを含む文字列は IPv6 として、含まない文字列は IPv4 として読む。
 * - IPv4: ドットで区切った 4 つの 10 進数（0〜255）。先頭に余分な 0 を付けた数（`01` など）は受け付けない
 * - IPv6: コロンで区切った 16 進数（1〜4 桁）のグループ。`::` での省略（一か所だけ）と、末尾を IPv4 の形で書く書き方（`::ffff:192.0.2.1`）を受け付ける。大文字と小文字は区別しない
 * ゾーン（`%eth0`）、角括弧、ポート、前後の空白を含む文字列は読まない。
 * 読めないときは `undefined` を返す。
 *
 * @spec RFC 8705 §2.1.2
 * @spec RFC 5952 §8
 * @spec RFC 4291 §2.2
 */
export function parseIpAddress(text: string): Uint8Array | undefined {
  return text.includes(':') ? parseIpv6Address(text) : parseIpv4Address(text);
}

/**
 * IPv4 のアドレスの文字列（ドットで区切った 4 つの 10 進数）を 4 バイトに直して返す。読めないときは `undefined` を返す。
 */
function parseIpv4Address(text: string): Uint8Array | undefined {
  const parts = text.split('.');
  if (parts.length !== 4) return undefined;
  const bytes = new Uint8Array(4);
  for (const [index, part] of parts.entries()) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part) || Number(part) > 255) return undefined;
    bytes[index] = Number(part);
  }
  return bytes;
}

/**
 * IPv6 のアドレスの文字列を 16 バイトに直して返す。読めないときは `undefined` を返す。
 *
 * `::` は一か所だけ使え、一つ以上の 0 のグループを表す（RFC 4291 §2.2）。
 * `::` が無いときはグループがちょうど 8 つ、あるときは 7 つ以下でなければならない。
 *
 * @spec RFC 4291 §2.2
 */
function parseIpv6Address(text: string): Uint8Array | undefined {
  const halves = text.split('::');
  if (halves.length > 2) return undefined;
  const compressed = halves.length === 2;
  const head = ipv6GroupsOf(halves[0] ?? '', !compressed);
  const tail = compressed ? ipv6GroupsOf(halves[1] ?? '', true) : [];
  if (head === undefined || tail === undefined) return undefined;
  const count = head.length + tail.length;
  if (compressed ? count > 7 : count !== 8) return undefined;
  const groups = [...head, ...new Array<number>(8 - count).fill(0), ...tail];
  const bytes = new Uint8Array(16);
  for (const [index, group] of groups.entries()) {
    bytes[index * 2] = group >> 8;
    bytes[index * 2 + 1] = group & 0xff;
  }
  return bytes;
}

/**
 * IPv6 のアドレスの、`::` で分けた片側を、16 ビットのグループの並びにして返す。
 *
 * 空の文字列は、グループを持たない。
 * `last` が `true`（アドレスの末尾の側）のときだけ、最後の部分を IPv4 の形で書いてよく、二つのグループになる。
 * 1〜4 桁の 16 進数でない部分があれば `undefined` を返す。
 *
 * @spec RFC 4291 §2.2
 */
function ipv6GroupsOf(half: string, last: boolean): number[] | undefined {
  if (half === '') return [];
  const parts = half.split(':');
  const groups: number[] = [];
  for (const [index, part] of parts.entries()) {
    if (last && index === parts.length - 1 && part.includes('.')) {
      const ipv4 = parseIpv4Address(part);
      if (ipv4 === undefined) return undefined;
      groups.push(((ipv4[0] as number) << 8) | (ipv4[1] as number), ((ipv4[2] as number) << 8) | (ipv4[3] as number));
      continue;
    }
    if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return undefined;
    groups.push(Number.parseInt(part, 16));
  }
  return groups;
}
