import { pendingRequestContext } from './pending.js';
import { defineFeature } from '../feature.js';
import './dependencies.js';
import { parConfig } from './config.js';
import { parRoute } from './endpoints/par/pipeline.js';
import { parStore } from './store.js';

/**
 * Pushed Authorization Requests (RFC 9126): POST /par, and the
 * resolve-pushed-request block of endpoints/authorize/pipeline.ts, which
 * expands a URN request_uri into the pushed parameters. Settings are in
 * config.ts.
 */
export const par = defineFeature({
  id: 'par',
  routes: [parRoute],
  // RFC 9126 §5 metadata. require_pushed_authorization_requests is only
  // advertised when PAR is actually enforced (its default is false).
  discovery: (issuer) => ({
    ...(parConfig.signedRequestAlgorithms ? { require_signed_request_object: true } : {}),
    pushed_authorization_request_endpoint: `${issuer}/par`,
    ...(parConfig.requirePushedAuthorizationRequests ? { require_pushed_authorization_requests: true } : {}),
  }),
  context: ({ deps, stores }) => {
    const store = stores.parStore ?? parStore;
    return parConfig.allowPendingRequestReuse ? pendingRequestContext(store, deps.transactionStore) : { parStore: store };
  },
});
