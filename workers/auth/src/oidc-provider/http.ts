/**
 * What the file of the framework (hono.ts, nextjs.ts, ...) and the provider
 * hand to each other: a request (ProviderRequest) and its answer
 * (ProviderResponse).
 *
 * Both are plain values. The provider builds no Request, Response or Headers
 * of the Fetch API and no object of a framework, so the file of a framework
 * only copies the values: out of its own request, and into its own response.
 */

/** One request, as the file of the framework takes it apart. */
export interface ProviderRequest {
  /** The HTTP method in upper case. */
  method: string;
  /** The query of the URL as it was sent, with or without the leading `?`. */
  query: string;
  /**
   * The headers, by their name in lower case. A header sent more than once is
   * one value: joined with `, ` (Cookie with `; `), or, on a framework that
   * reads `req.headers` of node:http (Express, Fastify), the first of them for
   * some headers (Authorization and Content-Type among them).
   */
  headers: Readonly<Record<string, string | undefined>>;
  /**
   * Reads the body as UTF-8 text: an empty string when there is none. It is a
   * function so that the provider reads no body of a GET or of a method it
   * refuses, and can check the headers first (the registration endpoint).
   * (Fastify reads the body itself, up to its bodyLimit, before it calls the
   * provider.) A handler calls it at most once.
   */
  readBody: () => Promise<string>;
  /**
   * What the runtime gives the app beside the request: on Cloudflare Workers
   * the bindings of the Worker. Left out on a runtime that has none. Only what
   * connects the app to its database reads it, which knows the bindings the
   * app has.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  env?: any;
}

/** The answer to a request, which the file of the framework sends as it is. */
export interface ProviderResponse {
  /** The HTTP status code. */
  status: number;
  /**
   * The headers, except Set-Cookie. A name is case-insensitive, so the file of
   * the framework sets them one after another: of two spellings of one name the
   * later value is sent.
   */
  headers: Readonly<Record<string, string>>;
  /** The value of each Set-Cookie header, in order. Each is a header of its own. */
  cookies: readonly string[];
  /** The body as text, or null for an answer without one. */
  body: string | null;
}

/**
 * フォームの送信のフィールドを読んで返す。
 *
 * 読むのは、`Content-Type` が `application/x-www-form-urlencoded` のボディだけである。
 * ほかの形式のボディ（`multipart/form-data` など）のときと、ボディを読めないときは、フィールドを空にする。
 */
export async function formOf(request: ProviderRequest): Promise<URLSearchParams> {
  const [mediaType = ''] = (request.headers['content-type'] ?? '').split(';');
  if (mediaType.trim().toLowerCase() !== 'application/x-www-form-urlencoded') return new URLSearchParams();
  return new URLSearchParams(await request.readBody().catch(() => ''));
}

/**
 * フォームのフィールドの値を返す。
 *
 * 同じ名前のフィールドが複数あれば最後の値を返し、フィールドがなければ空文字列を返す。
 */
export function formFieldOf(form: URLSearchParams, name: string): string {
  return form.getAll(name).at(-1) ?? '';
}
