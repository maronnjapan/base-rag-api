/**
 * What an endpoint answers, as a value.
 *
 * A step returns this description, and the handler of the endpoint turns it
 * into the answer the framework sends with toResponse() (handler.ts).
 * A step that fails throws, and the respond-error step of its endpoint
 * returns the description of the failure.
 */

/** The description of a response: its status, its headers, and its body as JSON (`body`) or as text (`text`). */
export interface EndpointResponse {
  status: number;
  /** A JSON body (application/json). */
  body?: object;
  /** A raw body, with the Content-Type of `headers` (a signed JWT, application/jwt). */
  text?: string;
  /** The headers of this response (Cache-Control, WWW-Authenticate, ...). */
  headers?: Record<string, string>;
}

/**
 * The response headers a step decides before the response is known
 * (DPoP-Nonce). The handler holds one object for the request, the steps
 * write into it, and the handler puts them on whatever response the request
 * ends in: the success, a failure, or the response a step answers on the way.
 * A header of the EndpointResponse itself with the same name wins.
 */
export type ResponseHeaders = Record<string, string>;

/** The outcome of a pipeline of a screen when a function of steps.config.ts answered the request. */
export interface StepAnswer {
  kind: 'response';
  /** The response of the function, which the browser gets as it is. */
  response: EndpointResponse;
}
