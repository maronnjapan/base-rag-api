/**
 * A way to sign in that a feature adds to the login page, next to the
 * password form (the loginMethods hook of features/feature.ts).
 *
 * The login step asks every method what it shows for the transaction
 * (describe()), and the login screen carries the values that come back. The
 * page turns them into what the browser sees (login-method-view.ts), and
 * places it below the form. The method serves the rest of its sign-in itself,
 * on a route of its own feature.
 */
import type { AuthTransaction } from '../../core/index.js';
import type { ProviderDependencies } from '../../dependencies.js';

export interface LoginMethod<TDisplay = unknown> {
  /** A name for the method, such as 'google'. */
  readonly id: string;
  /**
   * The values the login page shows for the method, for this transaction;
   * undefined to show nothing (the method is not configured). They are plain
   * values: the page renders them, so the method reads no view.
   */
  describe(
    deps: ProviderDependencies,
    input: { transactionId: string; transaction: AuthTransaction },
  ): Promise<TDisplay | undefined>;
}

/** What one login method shows on the login screen (LoginScreen.loginMethods). */
export interface LoginMethodDisplay {
  /** The id of the LoginMethod the values come from; the page picks the view by it. */
  id: string;
  /** The values LoginMethod.describe() returned. */
  display: unknown;
}
