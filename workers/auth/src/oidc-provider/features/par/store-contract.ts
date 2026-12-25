/**
 * Pushed Authorization Requests (PAR) — RFC 9126
 *
 * ストア契約と、request_uri の URN 形式に関する定義。
 */

/**
 * RFC 9126 §2.2: 認可サーバーが返す `request_uri` の推奨形式。
 * 本実装はこの URN 形式のみを発行・受理する（URL 形式は非対応）。
 */
export const PAR_REQUEST_URI_PREFIX = 'urn:ietf:params:oauth:request_uri:';

export type { PushedAuthorizationRecord, PushedAuthorizationRequestStore } from '../../store.js';
