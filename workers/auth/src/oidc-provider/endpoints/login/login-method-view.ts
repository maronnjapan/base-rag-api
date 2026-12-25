/**
 * How the login page shows a login method a feature adds (the
 * loginMethodViews hook of features/feature.ts).
 *
 * LoginMethod.describe() (login-method.ts) returns plain values, so the login
 * steps run without a view. This is the other half, on the page's side: it
 * turns those values into what the page places below the password form.
 */
import type { ViewResult, Views } from '../../views.js';

export interface LoginMethodView<TDisplay = unknown> {
  /** The id of the LoginMethod whose values it renders. */
  readonly id: string;
  /**
   * Render the values LoginMethod.describe() returned. The view is one of
   * `views`, so an app can replace it.
   */
  render(views: Views, display: TDisplay): ViewResult;
}
