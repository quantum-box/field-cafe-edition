import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import MenuProductPhoto from './MenuProductPhoto'
import { json, mockApi } from './test/mockApi'

const item = { id: 'prod_latte', name: 'カフェラテ', description: null, price: 580, category: null, published: true, orderable: true, storefrontProductId: 'pd_latte' }
const imageUrl = 'https://images.example/latte.jpg'

beforeEach(() => {
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = vi.fn(() => 'blob:preview')
    static revokeObjectURL = vi.fn()
  })
})
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

function selectPhoto(file = new File(['photo'], 'latte.jpg', { type: 'image/jpeg' })) {
  fireEvent.change(screen.getByLabelText('商品写真を選ぶ'), { target: { files: [file] } })
  return file
}

test('previews and saves a photo through upload, PUT and confirmation', async () => {
  const fetchMock = mockApi([
    [/\/images\/upload-url$/, () => json({ uploadUrl: 'https://storage.example/upload', storageKey: 'photo-key' })],
    [/storage.example/, () => new Response(null, { status: 200 })],
    [/\/images\/confirm$/, () => json({ ...item, imageUrls: [imageUrl] })],
  ])
  const onUploaded = vi.fn()
  render(<MenuProductPhoto item={item} onUploaded={onUploaded} onBusyChange={vi.fn()} />)
  const file = selectPhoto()
  expect(await screen.findByAltText('選択した商品写真のプレビュー')).toHaveAttribute('src', 'blob:preview')
  fireEvent.click(screen.getByRole('button', { name: '写真を保存する' }))
  await screen.findByText(/写真を保存しました/)
  expect(onUploaded).toHaveBeenCalledWith({ ...item, imageUrls: [imageUrl] })
  const [, upload] = fetchMock.mock.calls.find(([url]) => String(url).includes('storage.example'))!
  expect(upload).toMatchObject({ method: 'PUT', body: file, credentials: 'omit' })
  expect(new Headers(upload?.headers).has('Authorization')).toBe(false)
  expect(new Headers(upload?.headers).get('Content-Type')).toBe('image/jpeg')
})

test('retries confirmation with the original key after a failure', async () => {
  let confirms = 0
  const fetchMock = mockApi([
    [/\/images\/upload-url$/, () => json({ uploadUrl: 'https://storage.example/upload', storageKey: 'same-key' })],
    [/storage.example/, () => new Response(null, { status: 200 })],
    [/\/images\/confirm$/, () => ++confirms === 1 ? json({ message: '保存を確認できませんでした' }, 502) : json(item)],
  ])
  render(<MenuProductPhoto item={item} onUploaded={vi.fn()} onBusyChange={vi.fn()} />)
  selectPhoto()
  fireEvent.click(screen.getByRole('button', { name: '写真を保存する' }))
  await screen.findByRole('alert')
  fireEvent.click(screen.getByRole('button', { name: '写真を保存する' }))
  await screen.findByText(/写真を保存しました/)
  expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/upload-url'))).toHaveLength(1)
  expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('storage.example'))).toHaveLength(1)
  expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/confirm'))).toHaveLength(2)
})

test('rejects unsupported photos before requesting storage', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch')
  render(<MenuProductPhoto item={item} onUploaded={vi.fn()} onBusyChange={vi.fn()} />)
  selectPhoto(new File(['pdf'], 'menu.pdf', { type: 'application/pdf' }))
  fireEvent.click(screen.getByRole('button', { name: '写真を保存する' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('JPEG・PNG・WebP・GIF')
  expect(fetchMock).not.toHaveBeenCalled()
  await waitFor(() => expect(screen.getByRole('button', { name: '写真を保存する' })).toBeEnabled())
})

test('opens the picker from the preview and cancels a new selection without changing the saved photo', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch')
  render(<MenuProductPhoto item={{ ...item, imageUrls: [imageUrl] }} onUploaded={vi.fn()} onBusyChange={vi.fn()} />)
  const input = screen.getByLabelText('商品写真を選ぶ')
  const click = vi.spyOn(input, 'click')
  fireEvent.click(screen.getByRole('button', { name: '写真を選び直す' }))
  expect(click).toHaveBeenCalledOnce()
  selectPhoto()
  expect(await screen.findByText('未保存')).toBeInTheDocument()
  expect(screen.getByText('latte.jpg')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '選択を取り消す' }))
  expect(screen.getByAltText('カフェラテの商品写真')).toHaveAttribute('src', imageUrl)
  expect(screen.queryByText('未保存')).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '写真を保存する' })).not.toBeInTheDocument()
  expect(fetchMock).not.toHaveBeenCalled()
})
