/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_FIELD_CAFE_API_BASE_URL?: string
  /** 公開アプリの origin。事前受付の URL（/r/{store}）を組み立てるのに使う。 */
  readonly VITE_FIELD_CAFE_PUBLIC_APP_URL?: string
  /** Cognito の InitiateAuth エンドポイント。サインインに要る。 */
  readonly VITE_FIELD_CAFE_COGNITO_ENDPOINT?: string
  /** Cognito の public client id。秘密ではない。 */
  readonly VITE_FIELD_CAFE_COGNITO_CLIENT_ID?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
