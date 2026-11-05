/** Fixed application return target, never an arbitrary URL supplied by a browser. */
export function onlinePaymentReturn(publicToken: string) {
  if (!/^[A-Za-z0-9_-]{22,512}$/.test(publicToken)) throw new Error('Invalid order entry point')
  const url = `https://fieldcafe.txcloud.app/o/${encodeURIComponent(publicToken)}/status`
  return { success_url: url, cancel_url: url }
}
