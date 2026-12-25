/**
 * The respond step of the discovery endpoint, run by the authorization server
 * metadata endpoint as well (pipeline.ts), so both documents are cached the
 * same way. The function is the discovery endpoint's own; this file describes
 * it as a box of the authorization-server-metadata endpoint.
 */
import { step } from '../../../../../endpoints/step.js';

export { respondDiscovery } from '../../../../../endpoints/discovery/steps/respond.js';

export const meta = step({
  id: 'respond',
  endpoint: 'authorization-server-metadata',
  feature: 'oauth-authorization-server-metadata',
  kind: 'respond',
  label: 'キャッシュ可能な JSON で応答する',
  spec: 'RFC 8414 §3.2',
  function: 'respondDiscovery',
  consumes: ['metadata'],
  produces: [],
  removable: false,
});
