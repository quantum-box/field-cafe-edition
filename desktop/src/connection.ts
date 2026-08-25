export type ConnectionState = 'loading' | 'connected' | 'error'

export const CONNECTION_LABELS: Record<ConnectionState, string> = {
  loading: '接続確認中',
  connected: '受付できます',
  error: 'ただいま受付できません',
}

/** 受付サービスの死活を確認する間隔。 */
export const HEALTH_POLL_INTERVAL_MS = 30_000
