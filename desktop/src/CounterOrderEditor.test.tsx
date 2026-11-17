import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import CounterOrderEditor from './CounterOrderEditor'
import { commandCounterOrder, getCounterOrder } from './api'
vi.mock('./api', async importOriginal => ({...await importOriginal<typeof import('./api')>(),getCounterOrder:vi.fn(),commandCounterOrder:vi.fn()}))
afterEach(()=>{cleanup();vi.resetAllMocks();sessionStorage.clear()})
it('retries an uncertain payment with the same request key and body',async()=>{
 const order={storeId:'store',version:3,total:500_000_000,refunded:0,paymentStatus:'unpaid',paymentMethod:'in_store',status:'placed',items:[{itemId:'line',productId:'coffee',name:'Coffee',quantity:1,unitPrice:500_000_000}]}
 vi.mocked(getCounterOrder).mockResolvedValue(order)
 vi.mocked(commandCounterOrder).mockRejectedValueOnce(new Error('connection lost')).mockResolvedValueOnce({...order,version:4,paymentStatus:'paid',change:100_000_000})
 const view = render(<CounterOrderEditor id="order" onChanged={vi.fn()} onClose={vi.fn()}/>)
 await screen.findByText(/合計 500円/)
 fireEvent.change(screen.getByLabelText('操作理由'),{target:{value:'店頭で現金受領'}})
 fireEvent.change(screen.getByLabelText('受取額／返金額（円）'),{target:{value:'600'}})
 fireEvent.click(screen.getByRole('button',{name:'入金を記録'}))
 await screen.findByText('connection lost')
 expect(screen.getByLabelText('受取額／返金額（円）')).toBeDisabled()
 view.unmount()
 render(<CounterOrderEditor id="order" onChanged={vi.fn()} onClose={vi.fn()}/>)
 await screen.findByText(/合計 500円/)
 expect(screen.getByLabelText('受取額／返金額（円）')).toBeDisabled()
 fireEvent.click(screen.getByRole('button',{name:'同じ操作を再試行'}))
 await waitFor(()=>expect(commandCounterOrder).toHaveBeenCalledTimes(2))
 expect(vi.mocked(commandCounterOrder).mock.calls[0]).toEqual(vi.mocked(commandCounterOrder).mock.calls[1])
 expect(await screen.findByText('記録しました。お釣り 100円')).toBeInTheDocument()
})
