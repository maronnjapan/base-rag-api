/**
 * What the handlers of the screens take: the values every endpoint gets
 * (EndpointInput, endpoints/handler.ts), and the views the screens render
 * with. The API endpoints render nothing, so they only declare EndpointInput.
 */
import type { EndpointInput, ProviderRoute } from '../endpoints/handler.js';
import type { Views } from '../views.js';

/** What the provider hands to the handler of a screen for one request. */
export interface ScreenInput extends EndpointInput {
  /** The views of views.tsx, with those of the `views` option in their place. */
  views: Views;
}

/** A path whose handlers may render a screen. The route of an API endpoint is one too. */
export type ScreenRoute = ProviderRoute<ScreenInput>;
