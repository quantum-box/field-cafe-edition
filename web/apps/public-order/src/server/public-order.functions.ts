import { paymentMethod } from './payment-return'
/**
 * What the order screens are allowed to ask the server for.
 *
 * These functions validate the browser's input, hand the work to whichever
 * `OrderingBackend` this deployment is configured for, and turn upstream
 * statuses into the two things the router understands: a rendered screen or a
 * not-found. The mapping lives here rather than in a backend so that both
 * backends produce the same screen for the same situation — that is the
 * compatibility contract the migration rests on.
 */
import { notFound } from '@tanstack/react-router'
import { createServerFn } from '@tanstack/react-start'
import { setResponseHeader, setResponseStatus } from '@tanstack/react-start/server'

import {
  SESSION_COOKIE_NAME,
  type BootstrapData,
  type Menu,
  type Order,
  type OrderEntryPoint,
  type PlaceOrderInput,
  type PlaceOrderLine,
  type ProductSelections,
} from '../public-order/api-contract'
import { orderingBackend } from './ordering-backend'
import { PublicOrderApiError } from './upstream'

const MAX_ITEMS = 50
const MAX_CUSTOMER_NAME = 100
const MAX_ID_LENGTH = 128
/** More toppings than this on one line is not an order, it is a mistake. */
const MAX_OPTIONS = 20
const MAX_NOTE_LENGTH = 200
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/u

/** Statuses that mean "this session has nothing to show", not "it broke". */
const NO_ORDER_STATUSES = [401, 404, 410]

function exposeError(error: unknown): never {
  if (error instanceof PublicOrderApiError) {
    setResponseStatus(error.status)
    throw new Error(error.message)
  }
  throw error
}

function requirePublicToken(data: { publicToken: string }): { publicToken: string } {
  if (!data || typeof data.publicToken !== 'string') {
    throw new Error('公開注文URLが正しくありません。')
  }
  const publicToken = data.publicToken.trim()
  if (publicToken.length < 22 || publicToken.length > 512 || /\s/u.test(publicToken)) {
    throw new Error('公開注文URLが正しくありません。')
  }
  return { publicToken }
}

function requireSessionInput(data: { publicToken: string }): { publicToken: string } {
  return requirePublicToken(data)
}

function requireBootstrapInput(data: { publicToken: string; preserveSession?: boolean }): {
  publicToken: string
  preserveSession: boolean
} {
  return {
    ...requirePublicToken(data),
    preserveSession: data.preserveSession === true,
  }
}

export const bootstrapPublicOrder = createServerFn({ method: 'GET' })
  .validator(requireBootstrapInput)
  .handler(async ({ data }): Promise<BootstrapData> => {
    const backend = orderingBackend()
    try {
      const entry = await backend.entryPoint(data.publicToken)
      // A QR is scanned by one person at one table, so the session can start
      // with the page. Reuse it on reload only for the same printed QR.
      // A kiosk always waits for an explicit start; status must never
      // create a replacement session or show an order from another QR.
      if (data.preserveSession) {
        if (!await backend.resumeSession(data.publicToken)) {
          throw new PublicOrderApiError(401, 'no_session', '注文セッションの期限が切れました。QRコードから注文を開始してください。')
        }
      } else if (entry.entryMode === 'qr') {
        try {
          if (!await backend.resumeSession(data.publicToken)) await backend.startSession(data.publicToken)
        } catch (error) {
          if (error instanceof PublicOrderApiError && error.code === 'visit_ended') {
            return { entry, visitEnded: true }
          }
          throw error
        }
      }
      return { entry, realtime: await backend.sharedSession?.() ?? false }
    } catch (error) {
      if (error instanceof PublicOrderApiError && (error.status === 404 || error.status === 410)) {
        setResponseStatus(error.status)
        throw notFound()
      }
      exposeError(error)
    }
  })

export const createGuestSession = createServerFn({ method: 'POST' })
  .validator(requireSessionInput)
  .handler(async ({ data }): Promise<{ ok: true; menu: Menu }> => {
    const backend = orderingBackend()
    try {
      await backend.startSession(data.publicToken)
      return { ok: true, menu: await backend.menu() }
    } catch (error) {
      exposeError(error)
    }
  })

export const getPublicMenu = createServerFn({ method: 'GET' }).handler(async (): Promise<Menu> => {
  try {
    setResponseHeader('Cache-Control', 'no-store')
    return await orderingBackend().menu()
  } catch (error) {
    exposeError(error)
  }
})

function requireProductId(data: { productId: string }): { productId: string } {
  const productId = typeof data?.productId === 'string' ? data.productId.trim() : ''
  if (!productId || productId.length > MAX_ID_LENGTH || /\s/u.test(productId)) {
    throw new Error('商品IDが正しくありません。')
  }
  return { productId }
}

/**
 * The choices behind one item, read when it is tapped rather than with the
 * board: most items have none, and a menu of forty need not cost forty
 * round trips before the first one can be chosen.
 */
export const getProductSelections = createServerFn({ method: 'GET' })
  .validator(requireProductId)
  .handler(async ({ data }): Promise<ProductSelections> => {
    try {
      setResponseHeader('Cache-Control', 'no-store')
      return await orderingBackend().productSelections(data.productId)
    } catch (error) {
      exposeError(error)
    }
  })

function validateChoiceId(value: unknown): string {
  const id = typeof value === 'string' ? value.trim() : ''
  if (!id || id.length > MAX_ID_LENGTH || /\s/u.test(id)) {
    throw new Error('選択肢の指定が正しくありません。')
  }
  return id
}

function validatePlaceOrder(data: PlaceOrderInput): PlaceOrderInput {
  if (!data || typeof data !== 'object') {
    throw new Error('注文内容が正しくありません。')
  }
  if (!IDEMPOTENCY_KEY_PATTERN.test(data.idempotencyKey)) {
    throw new Error('注文の再送キーが正しくありません。')
  }
  if (!Array.isArray(data.items) || data.items.length === 0 || data.items.length > MAX_ITEMS) {
    throw new Error('商品を1つ以上選んでください。')
  }
  const items = data.items.map((item): PlaceOrderLine => {
    const productId = item.productId.trim()
    const quantity = Math.trunc(item.quantity)
    if (!productId || productId.length > MAX_ID_LENGTH || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 99) {
      throw new Error('商品の数量またはIDが正しくありません。')
    }
    const variantId = item.variantId === undefined ? undefined : validateChoiceId(item.variantId)
    if (item.optionIds !== undefined && (!Array.isArray(item.optionIds) || item.optionIds.length > MAX_OPTIONS)) {
      throw new Error('選択肢の指定が正しくありません。')
    }
    const optionIds = item.optionIds?.map(validateChoiceId)
    const note = typeof item.note === 'string' ? item.note.trim() : ''
    if (note.length > MAX_NOTE_LENGTH) {
      throw new Error(`備考は${MAX_NOTE_LENGTH}文字以内で入力してください。`)
    }
    return {
      productId,
      quantity,
      ...(variantId ? { variantId } : {}),
      ...(optionIds && optionIds.length > 0 ? { optionIds } : {}),
      ...(note ? { note } : {}),
    }
  })
  const customerName = data.customerName?.trim()
  if (customerName && customerName.length > MAX_CUSTOMER_NAME) {
    throw new Error('お名前は100文字以内で入力してください。')
  }
  return {
    idempotencyKey: data.idempotencyKey,
    ...(paymentMethod(data.paymentMethod) ? { paymentMethod: paymentMethod(data.paymentMethod) } : {}),
    ...(customerName ? { customerName } : {}),
    items,
  }
}

export const placePublicOrder = createServerFn({ method: 'POST' })
  .validator(validatePlaceOrder)
  .handler(async ({ data }): Promise<Order> => {
    const input = validatePlaceOrder(data)
    try {
      setResponseHeader('Cache-Control', 'no-store')
      return await orderingBackend().placeOrder(input)
    } catch (error) {
      exposeError(error)
    }
  })

export const getCurrentPublicOrder = createServerFn({ method: 'GET' }).handler(
  async (): Promise<Order | null> => {
    try {
      setResponseHeader('Cache-Control', 'no-store')
      return await orderingBackend().currentOrder()
    } catch (error) {
      if (error instanceof PublicOrderApiError && NO_ORDER_STATUSES.includes(error.status)) {
        return null
      }
      exposeError(error)
    }
  },
)

export const resetPublicSession = createServerFn({ method: 'POST' }).handler(async () => {
  try {
    setResponseHeader('Cache-Control', 'no-store')
    await orderingBackend().endSession()
    return { ok: true, cookieName: SESSION_COOKIE_NAME }
  } catch (error) {
    exposeError(error)
  }
})

export function entryLabel(entry: OrderEntryPoint): string {
  return entry.tableName ? `${entry.storeName} · ${entry.tableName}` : entry.storeName
}
