import type { ParEndpointResponse } from '../response.js';
import { step } from '../../../../../endpoints/step.js';
import type { EndpointResponse } from '../../../../../endpoints/response.js';

export const meta = step({
  id: 'respond',
  endpoint: 'par',
  feature: 'par',
  kind: 'respond',
  label: '201 で応答する（no-store）',
  spec: 'RFC 9126 §2.2',
  function: 'respondPar',
  consumes: ['parResponse'],
  produces: [],
  removable: false,
});

/**
 * レスポンスの JSON を、キャッシュを禁止して返す。
 *
 * `Cache-Control: no-cache, no-store` と `Pragma: no-cache` を付け、ステップが指定したヘッダー（`WWW-Authenticate` など）を加えて、指定のステータスコードで応答する（RFC 9126 §2.2）。
 *
 * @spec RFC 9126 §2.2
 */
export function respondPar(response: ParEndpointResponse): EndpointResponse {
  return {
    status: response.status,
    body: response.body,
    headers: { 'Cache-Control': 'no-cache, no-store', Pragma: 'no-cache', ...response.headers },
  };
}
