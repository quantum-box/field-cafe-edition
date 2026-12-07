import { callNumber } from '../../../../../shared/order-number'

/** お呼びするときの短い番号を大きく、元の注文番号を小さく添える。 */
export function OrderNumber({ orderNumber }: { orderNumber?: string }) {
  const short = callNumber(orderNumber)
  if (!orderNumber) return <><p className="order-number-label">注文番号</p><strong className="order-number order-number-missing">番号を確認できません。スタッフにお声がけください。</strong></>
  if (!short) return <><p className="order-number-label">注文番号</p><strong className="order-number order-number-long">{orderNumber}</strong></>
  return <>
    <p className="order-number-label">お呼び出し番号</p>
    <strong className="order-number">{short}</strong>
    <p className="order-number-full">注文番号 {orderNumber}</p>
  </>
}
