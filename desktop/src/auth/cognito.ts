/**
 * Cognito の username/password サインイン。
 *
 * 店舗の端末は業務用の共有マシンで、ブラウザのリダイレクトを挟む PKCE より、
 * 画面内で完結するほうが運用に合う。courseboard の `desktop/src/auth/cognito.ts`
 * と同じ `USER_PASSWORD_AUTH` を使う。
 *
 * ここが扱うのは Cognito との往復だけである。誰がどの店舗を扱えるかは Cafe API の
 * `GET /v1/session` が答える（ADR-0003）。
 */

const INITIATE_AUTH_TARGET = 'AWSCognitoIdentityProviderService.InitiateAuth'

interface CognitoAuthenticationResult {
  AccessToken?: string
  IdToken?: string
  RefreshToken?: string
  ExpiresIn?: number
}

interface CognitoResponse {
  AuthenticationResult?: CognitoAuthenticationResult
  ChallengeName?: string
  __type?: string
}

export interface CognitoTokens {
  accessToken: string
  idToken: string
  refreshToken?: string
  /** 絶対時刻（ミリ秒）。相対の残り秒より、保存して読み戻すときに間違えにくい。 */
  expiresAt: number
}

export class CognitoError extends Error {
  /** 入力が悪いのか、こちら側の都合かを分ける。再試行の可否がこれで決まる。 */
  readonly definitive: boolean

  constructor(message: string, definitive: boolean) {
    super(message)
    this.name = 'CognitoError'
    this.definitive = definitive
  }
}

/**
 * 期限が切れる少し前に切れたものとして扱う。往復の途中で切れて 401 を踏むより、
 * 手前で更新するほうが画面が止まらない。
 */
const EXPIRY_MARGIN_MS = 60_000

export function isExpired(tokens: CognitoTokens, now = Date.now()): boolean {
  return tokens.expiresAt - EXPIRY_MARGIN_MS <= now
}

export async function signInWithPassword(
  endpoint: string,
  clientId: string,
  username: string,
  password: string,
): Promise<CognitoTokens> {
  const response = await request(endpoint, {
    AuthFlow: 'USER_PASSWORD_AUTH',
    ClientId: clientId,
    AuthParameters: { USERNAME: username, PASSWORD: password },
  })

  if (response.ChallengeName === 'NEW_PASSWORD_REQUIRED') {
    // 初回パスワードの変更はこの端末では扱わない。管理画面で済ませてもらう。
    throw new CognitoError(
      'パスワードの初回変更が必要です。管理画面で変更してからサインインしてください。',
      true,
    )
  }
  return normalize(response.AuthenticationResult, true)
}

export async function refresh(
  endpoint: string,
  clientId: string,
  refreshToken: string,
): Promise<CognitoTokens> {
  const response = await request(endpoint, {
    AuthFlow: 'REFRESH_TOKEN_AUTH',
    ClientId: clientId,
    AuthParameters: { REFRESH_TOKEN: refreshToken },
  })
  return {
    ...normalize(response.AuthenticationResult, false),
    // 更新では refresh token が返らないことがある。前のものを持ち越す。
    refreshToken,
  }
}

async function request(
  endpoint: string,
  body: Record<string, unknown>,
): Promise<CognitoResponse> {
  let response: Response
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      credentials: 'omit',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/x-amz-json-1.1',
        'X-Amz-Target': INITIATE_AUTH_TARGET,
      },
      body: JSON.stringify(body),
    })
  } catch {
    throw new CognitoError('サインインサービスに接続できませんでした。', false)
  }

  const payload = (await response.json().catch(() => ({}))) as CognitoResponse
  if (!response.ok) {
    const definitive = response.status >= 400 && response.status < 500
    const code = payload.__type?.split('#').pop() ?? `HTTP_${response.status}`
    throw new CognitoError(messageFor(code, definitive), definitive)
  }
  return payload
}

function messageFor(code: string, definitive: boolean): string {
  switch (code) {
    case 'NotAuthorizedException':
    case 'UserNotFoundException':
      // どちらなのかは言わない。利用者名の存在を試せる画面にしない。
      return 'ユーザー名またはパスワードが違います。'
    case 'UserNotConfirmedException':
      return 'このアカウントはまだ有効化されていません。管理者にお問い合わせください。'
    case 'PasswordResetRequiredException':
      return 'パスワードの再設定が必要です。管理画面で再設定してください。'
    case 'TooManyRequestsException':
      return '試行回数が多すぎます。しばらくしてからもう一度お試しください。'
    default:
      return definitive
        ? 'サインインできませんでした。入力内容をご確認ください。'
        : 'サインインサービスが応答しません。しばらくしてからもう一度お試しください。'
  }
}

function normalize(
  result: CognitoAuthenticationResult | undefined,
  requireRefreshToken: boolean,
): CognitoTokens {
  if (!result?.AccessToken || !result.IdToken) {
    throw new CognitoError('サインインの応答が不完全でした。', true)
  }
  if (requireRefreshToken && !result.RefreshToken) {
    throw new CognitoError('サインインの応答が不完全でした。', true)
  }
  const expiresInSecs = typeof result.ExpiresIn === 'number' ? result.ExpiresIn : 3600
  return {
    accessToken: result.AccessToken,
    idToken: result.IdToken,
    refreshToken: result.RefreshToken,
    expiresAt: Date.now() + expiresInSecs * 1000,
  }
}
