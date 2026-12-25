import type { EndpointResponse } from '../../response.js';
import type { TokenEndpointResponse } from '../response.js';
import { step } from '../../step.js';

export const meta = step({
  id: 'respond',
  endpoint: 'token',
  kind: 'respond',
  label: '応答する（no-store）',
  spec: 'RFC 6749 §5.1',
  function: 'respondToken',
  consumes: ['tokenResponse'],
  produces: [],
  removable: false,
});

/**
 * レスポンスを、キャッシュさせない JSON で返す。
 *
 * `Cache-Control: no-store` と `Pragma: no-cache` と、レスポンスに指定されたヘッダーを付け、ボディを JSON にしてそのステータスコードで返す。
 * トークンレスポンスもエラーレスポンスも、キャッシュさせてはならない（MUST NOT）ためである。
 *
 * @spec RFC 6749 §5.1
 * @spec RFC 6749 §5.2
 */
export function respondToken(response: TokenEndpointResponse): EndpointResponse {
  return {
    status: response.status,
    body: response.body,
    headers: { 'Cache-Control': 'no-store', Pragma: 'no-cache', ...response.headers },
  };
}
