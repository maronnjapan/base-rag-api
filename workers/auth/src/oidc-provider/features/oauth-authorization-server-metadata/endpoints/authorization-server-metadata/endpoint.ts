import { defineEndpoint } from '../../../../endpoints/step.js';

/**
 * 認可サーバーのメタデータを JSON で返す。
 * 中身は `/.well-known/openid-configuration` と同じステップで組み立てた、同じ文書である。
 *
 * 有効な機能は、それぞれのエンドポイントや対応する値をメタデータに加える。
 * レスポンスは 1 時間キャッシュしてよい（`Cache-Control: public, max-age=3600`）。
 *
 * @spec RFC 8414 §3
 */
export const endpoint = defineEndpoint({
  id: 'authorization-server-metadata',
  order: 15,
  label: '認可サーバーのメタデータ',
  path: '/.well-known/oauth-authorization-server',
  methods: ['GET'],
  layer: 'metadata',
  group: { id: 'metadata', label: 'メタデータ' },
  spec: 'RFC 8414 §3',
  feature: 'oauth-authorization-server-metadata',
  rearrangeable: true,
  steps: [
    'collect-signing-algorithms',
    'build-metadata',
    'respond',
  ],
  edges: {
    chain: true,
  },
});
