/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_FIELD_CAFE_API_BASE_URL?: string
  /** Cognito の InitiateAuth エンドポイント。サインインに要る。 */
  readonly VITE_FIELD_CAFE_COGNITO_ENDPOINT?: string
  /** Cognito の public client id。秘密ではない。 */
  readonly VITE_FIELD_CAFE_COGNITO_CLIENT_ID?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
