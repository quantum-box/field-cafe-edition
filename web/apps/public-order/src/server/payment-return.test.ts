import { expect, it } from 'vitest'
import { onlinePaymentReturn, paymentMethod } from './payment-return'
it('uses a fixed application return target and rejects an injected URL',()=>{expect(onlinePaymentReturn('a'.repeat(32)).success_url).toBe(`https://fieldcafe.txcloud.app/o/${'a'.repeat(32)}/status`);expect(()=>onlinePaymentReturn('https://attacker.example')).toThrow()})

it('validates payment selection without dropping online checkout', () => { expect(paymentMethod('online')).toBe('online'); expect(paymentMethod(undefined)).toBeUndefined(); expect(() => paymentMethod('cash_override')).toThrow() })
