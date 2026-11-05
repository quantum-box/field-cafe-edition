import { expect, it } from 'vitest'
import { onlinePaymentReturn } from './payment-return'
it('uses a fixed application return target and rejects an injected URL',()=>{expect(onlinePaymentReturn('a'.repeat(32)).success_url).toBe(`https://fieldcafe.txcloud.app/o/${'a'.repeat(32)}/status`);expect(()=>onlinePaymentReturn('https://attacker.example')).toThrow()})
