/**
 * The setting of the refresh-token feature, added to ProviderConfig
 * (config.ts). Its default is in feature.ts.
 */
declare module '../../config.js' {
  interface ProviderConfig {
    /**
     * `refresh_token` グラントで、リフレッシュトークンをローテーションするか（OAuth 2.1 §4.3.1）。
     *
     * - `true`（既定）: リフレッシュのたびに新しいリフレッシュトークンを発行してレスポンスに入れ、
     *   提示されたリフレッシュトークンを使用済みにする。使用済みのものが再び提示されたら、同じグラントの
     *   トークンを失効させて `invalid_grant` で拒否する（RFC 9700 §4.14.2）。
     * - `false`: 新しいリフレッシュトークンを発行せず、レスポンスに `refresh_token` を入れない。
     *   提示されたリフレッシュトークンを使用済みにしないので、クライアントは同じものを使い続ける（RFC 6749 §6）。
     *   有効期限（`refreshTokenAbsoluteLifetime`）と、結び付けたログインセッションの扱いは `true` と同じである。
     *
     * どちらにするかは、この OP を使うプロジェクトが決める。
     * RFC 9700 §4.14.2 は、パブリッククライアントのリフレッシュトークンを、送信者制約（DPoP の鍵への束縛など）か
     * ローテーションのどちらかで守ることを求めているが、`false` にしても、送信者制約の無いパブリッククライアントへの
     * 発行は止めない。
     */
    refreshTokenRotationEnabled: boolean;
  }
}

export {};
