export interface HealthResponse {
  status: string
  service: string
}

export interface ReceptionOwner {
  name: string
  nameKana: string
  phone: string
  email?: string
  address?: string
}

export interface ReceptionDog {
  name: string
  breed: string
  ageYears: number
  sex: 'male' | 'female'
}

export interface CreateReceptionInput {
  owner: ReceptionOwner
  dogs: ReceptionDog[]
  confirmedRules: string[]
}

export interface ReceptionResponse {
  receptionId: number
  status: 'accepted'
  dogCount: number
  totalAmount: number
}

const configuredBaseUrl = import.meta.env.VITE_FIELD_CAFE_API_BASE_URL?.replace(/\/$/, '')
const apiBaseUrl = configuredBaseUrl ?? (import.meta.env.DEV ? '/api' : 'http://127.0.0.1:8080')

async function apiError(response: Response): Promise<Error> {
  const fallback = `API returned ${response.status}`
  try {
    const body = (await response.json()) as { message?: string }
    return new Error(body.message ?? fallback)
  } catch {
    return new Error(fallback)
  }
}

// Every call below is served by the Rust API, which forwards it to TACHYON
// Field. The browser never holds a Field token itself.
async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${apiBaseUrl}${path}`, {
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...init?.headers,
    },
  })

  if (!response.ok) throw await apiError(response)
  if (response.status === 204) return undefined as T
  return response.json() as Promise<T>
}

export async function fetchHealth(signal?: AbortSignal): Promise<HealthResponse> {
  const response = await fetch(`${apiBaseUrl}/healthz`, {
    headers: { Accept: 'application/json' },
    signal,
  })

  if (!response.ok) throw await apiError(response)
  return response.json() as Promise<HealthResponse>
}

export async function createReception(
  input: CreateReceptionInput,
): Promise<ReceptionResponse> {
  const response = await fetch(`${apiBaseUrl}/v1/receptions`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(input),
  })

  if (!response.ok) throw await apiError(response)
  return response.json() as Promise<ReceptionResponse>
}

export interface MenuCategory {
  id: string
  name: string
}

export interface MenuEntry {
  id: string
  name: string
  description: string | null
  price: number
  categoryId: string | null
}

export interface Menu {
  categories: MenuCategory[]
  items: MenuEntry[]
}

export type OrderChannel = 'self' | 'staff'

export interface PlaceOrderInput {
  sessionId: string
  channel: OrderChannel
  tableNumber?: string
  customerName?: string
  items: { productId: string; quantity: number }[]
}

export interface OrderItem {
  productId: string
  name: string
  quantity: number
  amount: number
}

export interface Order {
  orderId: string
  status: string
  paymentStatus: string
  channel: OrderChannel | null
  tableNumber: string | null
  customerName: string | null
  totalAmount: number
  placedAt: string
  items: OrderItem[]
}

// Field's pickup lifecycle, in the order a cafe walks through it.
export type OrderTransition = 'confirm' | 'prepare' | 'ready' | 'pickup' | 'cancel'

export interface MenuItem {
  id: string
  name: string
  description: string | null
  price: number
  category: string | null
  published: boolean
  // False while the item exists only in the ERP master and no storefront
  // product answers to its name.
  orderable: boolean
}

export interface MenuItemInput {
  name: string
  description?: string | null
  price: number
  category?: string | null
  published: boolean
}

export function fetchMenu(signal?: AbortSignal): Promise<Menu> {
  return request<Menu>('/v1/menu', { signal })
}

export function placeOrder(input: PlaceOrderInput): Promise<Order> {
  return request<Order>('/v1/orders', { method: 'POST', body: JSON.stringify(input) })
}

export function fetchOrders(scope: 'open' | 'all' = 'open', signal?: AbortSignal): Promise<Order[]> {
  return request<{ orders: Order[] }>(`/v1/orders?scope=${scope}`, { signal }).then(
    (body) => body.orders,
  )
}

export function advanceOrder(orderId: string, transition: OrderTransition): Promise<Order> {
  return request<Order>(`/v1/orders/${orderId}/${transition}`, { method: 'POST' })
}

export function fetchMenuItems(signal?: AbortSignal): Promise<MenuItem[]> {
  return request<{ items: MenuItem[] }>('/v1/menu/items', { signal }).then((body) => body.items)
}

export function createMenuItem(input: MenuItemInput): Promise<MenuItem> {
  return request<MenuItem>('/v1/menu/items', { method: 'POST', body: JSON.stringify(input) })
}

export function updateMenuItem(itemId: string, input: MenuItemInput): Promise<MenuItem> {
  return request<MenuItem>(`/v1/menu/items/${itemId}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  })
}

export function deleteMenuItem(itemId: string): Promise<void> {
  return request<void>(`/v1/menu/items/${itemId}`, { method: 'DELETE' })
}
