/**
 * EXTENSION (mtls): the subject alternative names of a client certificate
 * (the subjectAltName extension, RFC 5280 §4.2.1.6), read from its DER.
 *
 * tls_client_auth (RFC 8705 §2.1) compares a subject alternative name of the
 * certificate with the one the client registered (subject.ts). This module
 * walks the DER (ITU-T X.690) only as far as the extension: it verifies no
 * signature, reads no validity period and no other part of the certificate.
 * The TLS terminator in front of the OP validated the certificate; the OP
 * only reads the names out of it.
 *
 * It uses no X.509 library, only typed arrays. A certificate it cannot walk
 * has no names, so it authenticates no client.
 */

/** The subject alternative names of a certificate tls_client_auth compares, by their kind. */
export interface SubjectAlternativeNames {
  /** The dNSName entries. */
  readonly dns: readonly string[];
  /** The uniformResourceIdentifier entries. */
  readonly uri: readonly string[];
  /** The iPAddress entries, in binary: 4 bytes for IPv4, 16 for IPv6. */
  readonly ip: readonly Uint8Array[];
  /** The rfc822Name entries. */
  readonly email: readonly string[];
}

/** One element of DER: its tag, and where its content starts and ends in the bytes. */
interface DerElement {
  readonly tag: number;
  readonly start: number;
  readonly end: number;
}

/** The tag of a SEQUENCE. */
const SEQUENCE = 0x30;
/** The tag of an OBJECT IDENTIFIER. */
const OBJECT_IDENTIFIER = 0x06;
/** The tag of an OCTET STRING. */
const OCTET_STRING = 0x04;
/** The tag of the extensions of a TBSCertificate: [3] EXPLICIT (RFC 5280 §4.1). */
const EXTENSIONS = 0xa3;
/** The content of the OBJECT IDENTIFIER of subjectAltName, 2.5.29.17 (RFC 5280 §4.2.1.6). */
const SUBJECT_ALT_NAME = [0x55, 0x1d, 0x11] as const;
/** The tags of the GeneralName choices read (RFC 5280 §4.2.1.6): [1] rfc822Name, [2] dNSName, [6] uniformResourceIdentifier, [7] iPAddress. */
const RFC822_NAME = 0x81;
const DNS_NAME = 0x82;
const UNIFORM_RESOURCE_IDENTIFIER = 0x86;
const IP_ADDRESS = 0x87;

/**
 * 証明書の DER から、SAN（subject alternative name）の項目を種類ごとに読んで返す。
 *
 * 読むのは、`subjectAltName` の拡張（OID 2.5.29.17）の 4 種類の項目だけである。
 * - `rfc822Name`（メールアドレス）、`dNSName`、`uniformResourceIdentifier`: 中身の ASCII の文字列をそのまま返す。ASCII でないバイトを含む項目は読まない
 * - `iPAddress`: 中身のバイト列をそのまま返す。4 バイト（IPv4）でも 16 バイト（IPv6）でもない項目は読まない
 * ほかの種類の項目（`otherName`、`directoryName` など）は読み飛ばす。
 *
 * 次のどれかに当たる証明書は、SAN を持たないものとして、どの種類も空の値を返す。エラーは投げない。
 * - DER として辿れない（長さが中身を超える、長さを決めない形、証明書の後ろに余りのバイトがある、など）
 * - 拡張（`extensions`）が無い、または `subjectAltName` の拡張が無い
 * - `subjectAltName` の拡張を二つ以上持つ（RFC 5280 §4.2 は同じ拡張を二つ持つことを禁じる。どちらを読むかで結果が変わるので、読まない）
 *
 * 証明書の署名、有効期限、主体の DN、ほかの拡張は読まない。
 *
 * @spec RFC 5280 §4.1
 * @spec RFC 5280 §4.2.1.6
 * @spec RFC 8705 §2.1.2
 */
export function readSubjectAlternativeNames(der: Uint8Array): SubjectAlternativeNames {
  const dns: string[] = [];
  const uri: string[] = [];
  const ip: Uint8Array[] = [];
  const email: string[] = [];
  const names = subjectAltNameOf(der);
  for (const name of names ?? []) {
    const content = der.subarray(name.start, name.end);
    if (name.tag === IP_ADDRESS) {
      if (content.length === 4 || content.length === 16) ip.push(content.slice());
      continue;
    }
    const target = name.tag === DNS_NAME ? dns : name.tag === UNIFORM_RESOURCE_IDENTIFIER ? uri : name.tag === RFC822_NAME ? email : undefined;
    if (target === undefined) continue;
    const text = asciiOf(content);
    if (text !== undefined) target.push(text);
  }
  return { dns, uri, ip, email };
}

/**
 * 証明書の DER から、`subjectAltName` の拡張の中の項目（GeneralName）を、DER の要素のまま返す。
 *
 * 証明書（Certificate）の最初の要素（TBSCertificate）から、`[3]` の拡張の並び（Extensions）を探し、OID が 2.5.29.17 の拡張の値（OCTET STRING）を、項目の並び（GeneralNames）として読む。
 * 辿れないとき、拡張が無いとき、`subjectAltName` の拡張が一つでないときは `undefined` を返す。
 *
 * @spec RFC 5280 §4.1
 * @spec RFC 5280 §4.2.1.6
 */
function subjectAltNameOf(der: Uint8Array): readonly DerElement[] | undefined {
  const certificate = readDerElement(der, 0, der.length);
  if (certificate === undefined || certificate.tag !== SEQUENCE || certificate.end !== der.length) return undefined;
  const tbsCertificate = readDerElement(der, certificate.start, certificate.end);
  if (tbsCertificate === undefined || tbsCertificate.tag !== SEQUENCE) return undefined;
  const wrapper = childrenOf(der, tbsCertificate)?.find((element) => element.tag === EXTENSIONS);
  if (wrapper === undefined) return undefined;
  const extensions = readDerElement(der, wrapper.start, wrapper.end);
  if (extensions === undefined || extensions.tag !== SEQUENCE || extensions.end !== wrapper.end) return undefined;

  const values: DerElement[] = [];
  for (const extension of childrenOf(der, extensions) ?? []) {
    const members = extension.tag === SEQUENCE ? childrenOf(der, extension) : undefined;
    const identifier = members?.[0];
    const value = members?.[members.length - 1];
    if (identifier === undefined || value === undefined || identifier.tag !== OBJECT_IDENTIFIER) continue;
    if (!sameBytes(der.subarray(identifier.start, identifier.end), SUBJECT_ALT_NAME)) continue;
    if (value.tag !== OCTET_STRING) return undefined;
    values.push(value);
  }
  const [value, ...others] = values;
  if (value === undefined || others.length > 0) return undefined;

  const generalNames = readDerElement(der, value.start, value.end);
  if (generalNames === undefined || generalNames.tag !== SEQUENCE || generalNames.end !== value.end) return undefined;
  return childrenOf(der, generalNames);
}

/**
 * `bytes` の `offset` から始まる DER の要素を一つ読み、タグと、中身の始まりと終わりの位置を返す。
 *
 * 要素は `limit` より前に収まっていなければならない。
 * 次のときは `undefined` を返す。
 * - タグと長さを読むだけのバイトが残っていない
 * - タグ番号が 31 以上（タグが複数バイト）である。証明書の SAN までの道には現れない
 * - 長さが、長さを決めない形（0x80。BER の形で、DER には無い）か、4 バイトを超える長さで書かれている
 * - 中身が `limit` を超える
 *
 * @spec RFC 5280 §4.1
 */
function readDerElement(bytes: Uint8Array, offset: number, limit: number): DerElement | undefined {
  if (offset + 2 > limit) return undefined;
  const tag = bytes[offset] as number;
  if ((tag & 0x1f) === 0x1f) return undefined;
  const first = bytes[offset + 1] as number;
  let start = offset + 2;
  let length = first;
  if (first >= 0x80) {
    const count = first & 0x7f;
    if (count === 0 || count > 4 || start + count > limit) return undefined;
    length = 0;
    for (let index = 0; index < count; index += 1) length = length * 256 + (bytes[start + index] as number);
    start += count;
  }
  const end = start + length;
  if (end > limit) return undefined;
  return { tag, start, end };
}

/**
 * DER の要素の中身を、要素の並びとして読んで返す。
 *
 * 中身の終わりまで要素を順に読む。途中の要素を読めないとき（{@link readDerElement}）は、読めた分も返さずに `undefined` を返す。
 */
function childrenOf(bytes: Uint8Array, parent: DerElement): DerElement[] | undefined {
  const children: DerElement[] = [];
  let offset = parent.start;
  while (offset < parent.end) {
    const child = readDerElement(bytes, offset, parent.end);
    if (child === undefined) return undefined;
    children.push(child);
    offset = child.end;
  }
  return children;
}

/**
 * バイト列を ASCII の文字列にして返す。
 *
 * SAN の `rfc822Name`、`dNSName`、`uniformResourceIdentifier` は IA5String で、ASCII の文字だけを持つ（RFC 5280 §4.2.1.6）。
 * 0x7f を超えるバイトを含むときは `undefined` を返す。
 *
 * @spec RFC 5280 §4.2.1.6
 */
function asciiOf(bytes: Uint8Array): string | undefined {
  let text = '';
  for (const byte of bytes) {
    if (byte > 0x7f) return undefined;
    text += String.fromCharCode(byte);
  }
  return text;
}

/**
 * 二つのバイト列が、同じ長さで同じ中身かどうかを返す。
 */
export function sameBytes(left: ArrayLike<number>, right: ArrayLike<number>): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}
