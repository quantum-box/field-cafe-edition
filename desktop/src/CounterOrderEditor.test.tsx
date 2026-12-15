import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import CounterOrderEditor from './CounterOrderEditor'
import { commandCounterOrder, getCounterOrder, listPhysicalOrderStores } from './api'
vi.mock('./api', async importOriginal => ({...await importOriginal<typeof import('./api')>(),getCounterOrder:vi.fn(),commandCounterOrder:vi.fn(),listPhysicalOrderStores:vi.fn()}))
beforeEach(()=>{vi.mocked(listPhysicalOrderStores).mockResolvedValue([{id:'sto_main',name:'わんテラス本店'}])})
afterEach(()=>{cleanup();vi.resetAllMocks();sessionStorage.clear()})
it('retries an uncertain payment with the same request key and body',async()=>{
 const order={storeId:'store',version:3,total:500_000_000,refunded:0,paymentStatus:'unpaid',paymentMethod:'in_store',status:'placed',items:[{itemId:'line',productId:'coffee',name:'Coffee',quantity:1,unitPrice:500_000_000}]}
 vi.mocked(getCounterOrder).mockResolvedValue(order)
 vi.mocked(commandCounterOrder).mockRejectedValueOnce(new Error('connection lost')).mockResolvedValueOnce({...order,version:4,paymentStatus:'paid',change:100_000_000})
 const view = render(<CounterOrderEditor id="order" onChanged={vi.fn()} onClose={vi.fn()}/>)
 await screen.findByText(/合計 500円/)
 fireEvent.change(screen.getByLabelText('操作理由（入金・返金の記録では必須）'),{target:{value:'店頭で現金受領'}})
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
it('removes a mistaken line without asking for a reason',async()=>{
 const order={storeId:'store',version:3,total:900_000_000,refunded:0,paymentStatus:'unpaid',paymentMethod:'in_store',status:'placed',items:[{itemId:'a',productId:'coffee',name:'Coffee',quantity:2,unitPrice:300_000_000},{itemId:'b',productId:'cake',name:'Cake',quantity:1,unitPrice:300_000_000}]}
 vi.mocked(getCounterOrder).mockResolvedValue(order)
 vi.mocked(commandCounterOrder).mockResolvedValue({...order,version:4})
 render(<CounterOrderEditor id="order" onChanged={vi.fn()} onClose={vi.fn()}/>)
 await screen.findByText(/合計 900円/)
 fireEvent.click(screen.getByRole('button',{name:'Cakeを削除'}))
 expect(screen.getByText('保存すると削除されます')).toBeInTheDocument()
 fireEvent.click(screen.getByRole('button',{name:'数量変更を記録'}))
 await waitFor(()=>expect(commandCounterOrder).toHaveBeenCalledTimes(1))
 const [id,action,body]=vi.mocked(commandCounterOrder).mock.calls[0]
 expect([id,action]).toEqual(['order','amend'])
 expect(body.items).toEqual([{itemId:'a',quantity:2},{itemId:'b',quantity:0}])
 expect(body.reason).not.toBe('')
 expect(body.expectedVersion).toBe(3)
})
it.each(['placed','confirmed','preparing','ready','picked_up'])('records a quantity change on an unpaid order at %s',async(status)=>{
 vi.mocked(getCounterOrder).mockResolvedValue({storeId:'store',version:3,total:300_000_000,refunded:0,paymentStatus:'unpaid',paymentMethod:'in_store',status,items:[{itemId:'a',productId:'coffee',name:'Coffee',quantity:1,unitPrice:300_000_000}]})
 render(<CounterOrderEditor id="order" onChanged={vi.fn()} onClose={vi.fn()}/>)
 expect(await screen.findByRole('button',{name:'数量変更を記録'})).toBeEnabled()
})
it('shows the store by name and says up front that payments need a reason',async()=>{
 vi.mocked(getCounterOrder).mockResolvedValue({storeId:'sto_main',version:1,total:500_000_000,refunded:0,paymentStatus:'unpaid',paymentMethod:'in_store',status:'placed',items:[]})
 render(<CounterOrderEditor id="order" onChanged={vi.fn()} onClose={vi.fn()}/>)
 expect(await screen.findByText(/店舗: わんテラス本店/)).toBeInTheDocument()
 expect(screen.queryByText(/sto_main/)).not.toBeInTheDocument()
 expect(screen.getByLabelText('操作理由（入金・返金の記録では必須）')).toHaveAccessibleDescription(/入金と返金を記録するときは必ず入力/)
})
