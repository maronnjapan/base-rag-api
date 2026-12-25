/**
 * OP のデータを置くデータベース（Cloudflare D1）。
 *
 * このファイルは maronn-oidc が上書きしない。
 * テーブルは、デプロイの前に `migrations/` の SQL で作る（`cf d1 migrations apply`）。
 * リクエストのたびにスキーマを確かめないので、テーブルのない D1 につなぐと、最初のクエリが失敗する。
 */
import type { D1Database } from '@cloudflare/workers-types';
import type { ProviderRequest } from '../http.js';
import type { SqlDatabase, SqlStatement } from './database.js';

/** リクエストの `env.DB`（D1）を、OP が使うデータベースにして返す。 */
export function createDatabase({ env }: ProviderRequest): SqlDatabase {
  return d1Database((env as { DB: D1Database }).DB);
}

/**
 * D1 を、OP が使うデータベースにして返す。
 *
 * D1 は書き込みを 1 つのプライマリで順に処理する。
 * そのため、認可コードやリフレッシュトークンを 1 回だけ使わせる検査（条件つきの UPDATE と DELETE）が、同時に届いたリクエストの間でも成り立つ。
 */
export function d1Database(d1: D1Database): SqlDatabase {
  return {
    async all<Row>(statement: SqlStatement): Promise<Row[]> {
      const result = await d1.prepare(statement.sql).bind(...statement.params).all<Row>();
      return result.results;
    },
    async run(statement: SqlStatement) {
      const result = await d1.prepare(statement.sql).bind(...statement.params).run();
      return { changes: result.meta.changes };
    },
  };
}
