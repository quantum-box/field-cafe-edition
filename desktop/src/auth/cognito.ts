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

const TARGET_PREFIX = 'AWSCognitoIdentityProviderService.'

interface CognitoAuthenticationResult {
  AccessToken?: string
  IdToken?: string
  RefreshToken?: string
  ExpiresIn?: number
}

interface CognitoResponse {
  AuthenticationResult?: CognitoAuthenticationResult
  ChallengeName?: string
  ChallengeParameters?: Record<string, string>
  Session?: string
  __type?: string
}

/**
 * 認証アプリ（6 桁のコード）を設定したアカウントの、パスワードのあとの手続き。
 * Cognito の手続きは約 3 分で切れる。
 */
export interface SoftwareTokenMfaChallenge {
  session: string
  username: string
}

export type PasswordSignIn =
  | { step: 'done'; tokens: CognitoTokens }
  | { step: 'software-token-mfa'; challenge: SoftwareTokenMfaChallenge }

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
  /** 確認コードの手続きが切れたので、パスワードの入力からやり直す。 */
  readonly startOver: boolean
  /** Cognito が返した種類（`NotAuthorizedException` など）。 */
  code?: string

  constructor(message: string, definitive: boolean, startOver = false) {
    super(message)
    this.name = 'CognitoError'
    this.definitive = definitive
    this.startOver = startOver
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
): Promise<PasswordSignIn> {
  const response = await request(endpoint, 'InitiateAuth', {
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
  if (response.ChallengeName === 'SOFTWARE_TOKEN_MFA') {
    if (!response.Session) throw new CognitoError('サインインの応答が不完全でした。', true)
    return {
      step: 'software-token-mfa',
      challenge: {
        session: response.Session,
        username: response.ChallengeParameters?.USER_ID_FOR_SRP || username,
      },
    }
  }
  return { step: 'done', tokens: normalize(response.AuthenticationResult, true) }
}

export const CODE_MISMATCH_MESSAGE =
  '確認コードが正しくありません。認証アプリに表示されている最新の 6 桁を入力してください。'
export const CHALLENGE_EXPIRED_MESSAGE =
  'サインインの手続きが途中で切れました。もう一度お試しください。'

/** 認証アプリの 6 桁で、パスワードのサインインを終える。 */
export async function confirmSoftwareTokenMfa(
  endpoint: string,
  clientId: string,
  challenge: SoftwareTokenMfaChallenge,
  code: string,
): Promise<CognitoTokens> {
  let response: CognitoResponse
  try {
    response = await request(endpoint, 'RespondToAuthChallenge', {
      ChallengeName: 'SOFTWARE_TOKEN_MFA',
      ClientId: clientId,
      Session: challenge.session,
      ChallengeResponses: {
        USERNAME: challenge.username,
        SOFTWARE_TOKEN_MFA_CODE: code,
      },
    })
  } catch (cause) {
    if (cause instanceof CognitoError) {
      if (cause.code === 'CodeMismatchException') {
        throw new CognitoError(CODE_MISMATCH_MESSAGE, true)
      }
      if (cause.code === 'NotAuthorizedException' || cause.code === 'ExpiredCodeException') {
        throw new CognitoError(CHALLENGE_EXPIRED_MESSAGE, true, true)
      }
    }
    throw cause
  }
  return normalize(response.AuthenticationResult, true)
}

export async function refresh(
  endpoint: string,
  clientId: string,
  refreshToken: string,
): Promise<CognitoTokens> {
  const response = await request(endpoint, 'InitiateAuth', {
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
  target: 'InitiateAuth' | 'RespondToAuthChallenge',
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
        'X-Amz-Target': `${TARGET_PREFIX}${target}`,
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
    const error = new CognitoError(messageFor(code, definitive), definitive)
    error.code = code
    throw error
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
