import { env } from 'cloudflare:workers'
import { notConfigured } from './upstream'

/** Nonempty sentinel: Tachyon rejects empty runtime binding values at deploy. */
export function orderSyncEnabled(): boolean {
  return !!env.ORDER_BFF_BASE_URL && env.ORDER_BFF_BASE_URL !== 'disabled'
}

export function orderSyncSecret(): string {
  const secret = (env as unknown as Record<string, unknown>).ORDER_SYNC_SECRET
  if (typeof secret !== 'string' || secret.length < 32) throw notConfigured('注文同期の認証設定がありません。')
  return secret
}
