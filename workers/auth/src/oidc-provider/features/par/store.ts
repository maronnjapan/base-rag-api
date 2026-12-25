import type {
  PushedAuthorizationRecord,
  PushedAuthorizationRequestStore,
} from './store-contract.js';

/**
 * in-memory Pushed Authorization Request store (RFC 9126).
 *
 * Set ProviderStores.parStore to share requests across instances. The
 * store must implement save and atomic consume. When allowing revisits,
 * also implement read and keep pending records for the transaction lifetime:
 *
 * - save(record): persist the pushed request, ideally with a TTL matching
 *   record.expiresAt so entries cannot pile up (RFC 9126 §7.3).
 * - consume(requestUri): fetch AND delete in one atomic operation. A
 *   non-atomic implementation lets the same request_uri be replayed
 *   concurrently. Treat requestUri as an opaque external value: never
 *   interpolate it into a query, always bind it as a parameter.
 */
export class InMemoryPushedAuthorizationRequestStore
  implements PushedAuthorizationRequestStore
{
  private records = new Map<string, PushedAuthorizationRecord>();

  private pending = new Set<string>();

  async save(record: PushedAuthorizationRecord): Promise<void> {
    this.evictExpired();
    this.records.set(record.requestUri, record);
  }

  /** 画面を開くときだけ参照し、最終応答まで消費しない。 */
  async read(requestUri: string): Promise<PushedAuthorizationRecord | null> {
    const record = this.records.get(requestUri);
    if (record && record.expiresAt.getTime() > Date.now()) this.pending.add(requestUri);
    return record ?? null;
  }

  async consume(requestUri: string): Promise<PushedAuthorizationRecord | null> {
    const record = this.records.get(requestUri);
    // Single use (RFC 9126 §7.3): delete on read, expired or not, so a replay of
    // the same reference can never succeed.
    this.records.delete(requestUri);
    this.pending.delete(requestUri);
    if (!record) {
      this.evictExpired();
      return null;
    }
    return record;
  }

  /** Drop entries whose lifetime has passed so an idle store cannot grow unbounded. */
  private evictExpired(): void {
    const now = Date.now();
    for (const [requestUri, record] of this.records) {
      if (record.expiresAt.getTime() + (this.pending.has(requestUri) ? 600_000 : 0) < now) {
        this.pending.delete(requestUri);
        this.records.delete(requestUri);
      }
    }
  }
}

// Kept on globalThis so every module that asks for the store gets the same one,
// also where a framework loads a module more than once (dev-mode hot reloads,
// separate module layers).
const parStoreRegistry = globalThis as typeof globalThis & {
  __oidcPushedAuthorizationRequestStore?: PushedAuthorizationRequestStore;
};

export const parStore: PushedAuthorizationRequestStore =
  (parStoreRegistry.__oidcPushedAuthorizationRequestStore ??=
    new InMemoryPushedAuthorizationRequestStore());
