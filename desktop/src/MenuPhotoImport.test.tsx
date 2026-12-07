import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import MenuPhotoImport from './MenuPhotoImport'
import { json, mockApi } from './test/mockApi'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

async function readPhoto() {
  fireEvent.click(screen.getByRole('button', { name: '写真からメニューを追加' }))
  const input = document.querySelector('input[type="file"]') as HTMLInputElement
  fireEvent.change(input, { target: { files: [new File(['jpeg'], 'board.jpg', { type: 'image/jpeg' })] } })
  await screen.findByLabelText('1行目のメニュー名')
}

test('reads a photo, lets staff fix and exclude rows, then registers the rest unpublished', async () => {
  const created: unknown[] = []
  const fetch = mockApi([
    [/\/v1\/menu\/extract$/, () =>
      json({ candidates: [
        { name: 'カフェラテ', price: 550, category: 'ドリンク', description: null },
        { name: 'ドッグクッキー', price: null, category: null, description: '国産' },
        { name: '読み間違い', price: 1, category: null, description: null },
      ] })],
    [/\/v1\/menu\/items$/, (_url, init) => {
      created.push(JSON.parse(String(init?.body)))
      return json({ id: `prod_${created.length}` }, 201)
    }],
  ])
  const onRegistered = vi.fn()
  render(<MenuPhotoImport onRegistered={onRegistered} />)
  await readPhoto()

  const extract = fetch.mock.calls.find(([url]) => String(url).endsWith('/v1/menu/extract'))
  expect(new Headers(extract?.[1]?.headers).get('Content-Type')).toBe('image/jpeg')

  // An unreadable price blocks registration until it is filled in.
  expect(screen.getByText('価格を入力してください')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: '選んだ3件を登録する' })).toBeDisabled()
  fireEvent.change(screen.getByLabelText('2行目の価格'), { target: { value: '300' } })
  fireEvent.click(screen.getByLabelText('3行目を登録する'))
  fireEvent.click(screen.getByRole('button', { name: '選んだ2件を登録する' }))

  await waitFor(() => expect(onRegistered).toHaveBeenCalled())
  expect(created).toEqual([
    { name: 'カフェラテ', price: 550, category: 'ドリンク', description: null, published: false },
    { name: 'ドッグクッキー', price: 300, category: null, description: '国産', published: false },
  ])
  expect(screen.getAllByText('登録済み')).toHaveLength(2)
  expect(screen.getByRole('status')).toHaveTextContent('2件を非公開で登録しました')
})

test('a failed row stays for another try while the others are saved', async () => {
  let calls = 0
  mockApi([
    [/\/v1\/menu\/extract$/, () =>
      json({ candidates: [
        { name: 'A', price: 100, category: null, description: null },
        { name: 'B', price: 200, category: null, description: null },
      ] })],
    [/\/v1\/menu\/items$/, () => (++calls === 2 ? json({ message: '同じ名前があります' }, 409) : json({ id: 'prod_a' }, 201))],
  ])
  render(<MenuPhotoImport onRegistered={() => {}} />)
  await readPhoto()
  fireEvent.click(screen.getByRole('button', { name: '選んだ2件を登録する' }))

  expect(await screen.findByRole('alert')).toHaveTextContent('1件を登録できませんでした')
  expect(screen.getByText('登録済み')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: '選んだ1件を登録する' })).toBeEnabled()
})

test('says so when nothing could be read', async () => {
  mockApi([[/\/v1\/menu\/extract$/, () => json({ candidates: [] })]])
  render(<MenuPhotoImport onRegistered={() => {}} />)
  fireEvent.click(screen.getByRole('button', { name: '写真からメニューを追加' }))
  const input = document.querySelector('input[type="file"]') as HTMLInputElement
  fireEvent.change(input, { target: { files: [new File(['x'], 'x.jpg', { type: 'image/jpeg' })] } })
  expect(await screen.findByRole('alert')).toHaveTextContent('メニューを読み取れませんでした')
})

test('registration is locked while a replacement photo is being read', async () => {
  let release: (response: Response) => void = () => {}
  let extracts = 0
  mockApi([
    [/\/v1\/menu\/extract$/, () =>
      ++extracts === 1
        ? json({ candidates: [{ name: 'A', price: 100, category: null, description: null }] })
        : new Promise<Response>((resolve) => { release = resolve })],
  ])
  render(<MenuPhotoImport onRegistered={() => {}} />)
  await readPhoto()
  const button = screen.getByRole('button', { name: '選んだ1件を登録する' })
  expect(button).toBeEnabled()

  const input = document.querySelector('input[type="file"]') as HTMLInputElement
  fireEvent.change(input, { target: { files: [new File(['b'], 'b.jpg', { type: 'image/jpeg' })] } })
  await waitFor(() => expect(button).toBeDisabled())
  release(json({ candidates: [] }))
})

test('a store switch mid-batch stops the remaining rows from reaching the new store', async () => {
  const session = await import('./auth/session')
  let store = { id: 'tn_a', name: 'A' }
  vi.spyOn(session, 'currentStore').mockImplementation(() => store as never)
  const created: string[] = []
  mockApi([
    [/\/v1\/menu\/extract$/, () =>
      json({ candidates: [
        { name: 'A1', price: 100, category: null, description: null },
        { name: 'A2', price: 200, category: null, description: null },
      ] })],
    [/\/v1\/menu\/items$/, (_url, init) => {
      created.push(JSON.parse(String(init?.body)).name)
      store = { id: 'tn_b', name: 'B' }
      return json({ id: 'prod_a1' }, 201)
    }],
  ])
  render(<MenuPhotoImport onRegistered={() => {}} />)
  await readPhoto()
  fireEvent.click(screen.getByRole('button', { name: '選んだ2件を登録する' }))

  expect(await screen.findByRole('alert')).toHaveTextContent('店舗が切り替わった')
  expect(created).toEqual(['A1'])
})

test('a billing refusal is shown in plain Japanese and blocks the next pick until staff retry', async () => {
  localStorage.clear()
  mockApi([[/\/v1\/menu\/extract$/, () =>
    json({ error: 'field_payment_required', message: 'このアカウントでは写真の読み取りが使えません。管理者に支払い設定を確認してください。' }, 402)]])
  const { unmount } = render(<MenuPhotoImport onRegistered={() => {}} />)
  fireEvent.click(screen.getByRole('button', { name: '写真からメニューを追加' }))
  fireEvent.change(document.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [new File(['x'], 'x.jpg', { type: 'image/jpeg' })] } })

  expect(await screen.findByRole('alert')).toHaveTextContent('管理者に支払い設定を確認してください')
  expect(screen.queryByText(/PaymentRequired|upstream/)).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: '写真を選ぶ' })).toBeDisabled()

  // The next visit says so before any photo is chosen.
  unmount()
  render(<MenuPhotoImport onRegistered={() => {}} />)
  fireEvent.click(screen.getByRole('button', { name: '写真からメニューを追加' }))
  expect(screen.getByRole('alert')).toHaveTextContent('写真の読み取りが使えません')
  expect(screen.getByRole('button', { name: '写真を選ぶ' })).toBeDisabled()

  fireEvent.click(screen.getByRole('button', { name: '支払い設定を済ませたので、もう一度試す' }))
  expect(screen.getByRole('button', { name: '写真を選ぶ' })).toBeEnabled()
  localStorage.clear()
})

test('raw upstream English is never shown for other read failures', async () => {
  mockApi([[/\/v1\/menu\/extract$/, () =>
    json({ error: 'field_unavailable', message: 'document extraction upstream returned status 503' }, 502)]])
  render(<MenuPhotoImport onRegistered={() => {}} />)
  fireEvent.click(screen.getByRole('button', { name: '写真からメニューを追加' }))
  fireEvent.change(document.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [new File(['x'], 'x.jpg', { type: 'image/jpeg' })] } })
  expect(await screen.findByRole('alert')).toHaveTextContent('時間をおいてもう一度お試しください')
  expect(screen.queryByText(/upstream/)).not.toBeInTheDocument()
})
