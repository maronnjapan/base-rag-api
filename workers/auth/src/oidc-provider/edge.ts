/**
 * What the app gives the provider to read a request with, which the steps must
 * not take: the functions that take values of the app out of the request
 * (ProviderEdge), and the one that connects the stores (ProviderStoresFactory).
 */
import type { ProviderRequest } from './http.js';
import type { CustomSessionRequestInput } from './session.js';
import type { Awaitable, ProviderStores } from './store.js';

/**
 * The functions of the app that read the request. A handler gets them next to
 * the dependencies (EndpointInput, endpoints/handler.ts). Only the
 * authorization endpoint takes them: its mapper
 * (endpoints/authorize/request.ts) uses customSessionRequestInputOf to build
 * what the session resolver reads.
 */
export interface ProviderEdge {
  /**
   * Take the members an app added to SessionRequestInput (session.ts) out of
   * the request. Without added members it returns an empty object.
   */
  customSessionRequestInputOf: (request: ProviderRequest) => CustomSessionRequestInput;
}

/**
 * The option of createProvider() / applyOidc() that supplies
 * ProviderEdge.customSessionRequestInputOf: required once an app has added a
 * member to SessionRequestInput, and not needed before that.
 */
export type SessionRequestInputOption = keyof CustomSessionRequestInput extends never
  ? unknown
  : { customSessionRequestInputOf: ProviderEdge['customSessionRequestInputOf'] };

/**
 * The stores of a request, built from the ProviderRequest: the function form
 * of the `storage` option of createProvider() / applyOidc(). It reads the
 * values of the runtime (a binding, a connection), so it stays at the edge
 * and the steps only see the stores it returns.
 */
export type ProviderStoresFactory = (request: ProviderRequest) => Awaitable<ProviderStores>;
