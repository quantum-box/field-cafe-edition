import { signalBoard } from './boardEvents'
import { accessToken, currentStore, signOut, type Store } from './auth/session'
import { boardSettingsFrom, type BoardSettings, type ServingChecklistSettings, type BoardStage, type ItemGroup } from './boardStages'

export interface HealthResponse {
  status: string
  service: string
  database: string
}

/** 料金表。金額も文言も API 側の定義が唯一の出所で、画面では持たない。 */
export interface Course {
  dogCount: number
  amount: number
  title: string
  note: string
  /** `day` until 15:00 JST, `evening` from then; the API sends only the current one. */
  period: 'day' | 'evening'
  /** Meal discount voucher included with the course, in yen. */
  mealVoucherAmount: number
}

export interface Rule {
  id: string
  title: string
  detail: string
}

export interface Range {
  min: number
  max: number
}

/** 入力値の上下限。画面のチェックにも API と同じ値を使う。 */
export interface Limits {
  dogAgeYears: Range
  phoneDigits: Range
  internationalPhoneDigits?: Range
}

export interface FieldConsentItem {
  consentKey: string
  label: string
  body: string | null
  required: boolean
  termsVersion: string
  active: boolean
}

export interface FieldConsentAnswer {
  consentKey: string
  label: string
  body: string | null
  termsVersion: string
  accepted: boolean
}

export interface ReceptionField {
  fieldKey: string
  label: string
  enabled: boolean
  /** 店頭スタッフが入力するときの必須（Field の「必須」）。 */
  required: boolean
  /** お客さま自身が入力するときの必須（Field の「お客様入力で必須」）。 */
  requiredForSelfEntry?: boolean
}

export type CustomValues = Record<string, string | number | boolean | null>

export interface CustomFieldDefinition {
  fieldKey: string
  entityType: 'consumer' | 'customer_subject'
  fieldType: 'text' | 'email' | 'tel' | 'number' | 'date' | 'select' | 'boolean'
  label: string
  required: boolean
  active: boolean
  options: string[] | null
  placeholder: string | null
  sortOrder: number
}

export interface ReceptionForm {
  receptionFields: ReceptionField[]
  customFieldDefinitions: CustomFieldDefinition[]
  membershipPlans?: { id: string; name: string; feeJpy: number | null; active: boolean }[]
  fieldConsentItems?: FieldConsentItem[]
  courses: Course[]
  rules: Rule[]
  limits: Limits
}

export type DogSex = 'male' | 'female'

export interface ReceptionAddress {
  /** ISO 3166-1 alpha-2. Missing on an address saved before the country was asked: Japan. */
  country?: string
  postalCode: string
  state: string
  city: string
  address1: string
  address2?: string
}

export interface ReceptionOwnerInput {
  birthDate?: string
  sex?: string
  customFields?: CustomValues
  address?: ReceptionAddress
  name: string
  nameKana: string
  phone: string
  email?: string
}

export interface ReceptionDogInput {
  birthDate?: string
  note?: string
  customFields?: CustomValues
  name: string
  breed: string
  ageYears: number | null
  sex: DogSex | ''
}

export interface NewReceptionCredential {
  dogIndex: number
  kind: string
  label: string
  issuedOn?: string
  expiresOn?: string
  verified: boolean
}

export interface ReceptionCredentialUpdate {
  id: string
  expectedUpdatedAt: string
  label: string
  issuedOn: string | null
  expiresOn: string | null
  verified: boolean | null
}

export interface CreateReceptionInput {
  acknowledgedMissingFields?: string[]
  fieldConsents?: FieldConsentAnswer[]
  planId?: string
  confirmedCustomerId?: string
  confirmedSubjectIds?: (string | null)[]
  confirmedCredentialIds?: string[]
  newCredentials?: NewReceptionCredential[]
  credentialUpdates?: ReceptionCredentialUpdate[]
  owner: ReceptionOwnerInput
  dogs: ReceptionDogInput[]
  confirmedRules: string[]
}

export interface DogRecord {
  dogId: number
  name: string
  breed: string
  ageYears: number | null
  sex: DogSex | ''
}

/** 受付時点のお客さま。`customerId` は TACHYON Field の顧客 ID。 */
export interface ReceptionGuest {
  customerId: string
  name: string
  nameKana: string
  phone: string
}

export interface ReceptionRecord {
  receptionId: number
  receptionNumber: string
  businessDate: string
  receivedAt: string
  dogCount: number
  totalAmount: number
  confirmedRules: string[]
  customer: ReceptionGuest
  dogs: DogRecord[]
  /** 飲食割引券を注文で使い済みか。 */
  mealVoucherUsed?: boolean
}

export interface CreateReceptionResponse extends ReceptionRecord {
  status: 'accepted'
}

/** Field の顧客台帳の1件に、このアプリが持つ愛犬と来場実績を重ねたもの。 */
export interface CustomerRecord {
  customerId: string
  name: string
  nameKana: string | null
  phone: string | null
  email: string | null
  visitCount: number
  lastVisitedAt: string | null
  totalAmount: number
  dogs: DogRecord[]
}

export interface CustomerDetail extends CustomerRecord {
  receptions: ReceptionRecord[]
}

export interface ReturningCustomer {
  customerId: string
  owner: ReceptionOwnerInput
  lastVisitedAt: string | null
  dogs: DogRecord[]
  membershipPlan?: string
}

export type MembershipMatch = { by: 'dogName' | 'memberNumber'; value: string }

export interface DashboardResponse {
  businessDate: string
  today: {
    receptionCount: number
    dogCount: number
    totalAmount: number
    guestCount: number
    firstVisitCount: number
    /** スマートフォンで事前受付を済ませ、まだ店頭でコードを入力していない件数。 */
    pendingPreReceptionCount: number
  }
}

/** 事前受付に書かれた愛犬。受付が成立するまで ID を持たない。 */
export interface PreReceptionDog {
  name: string
  birthDate?: string
  breed: string
  ageYears: number | null
  sex: DogSex
}

/**
 * スマートフォンからの事前受付（ADR-0004）。お客さまはまだ Field の台帳に
 * 居らず、店頭端末で受付コードを入力したときにはじめて登録される。
 */
export interface PreReceptionSummary {
  reception?: CreateReceptionInput
  returningVisit?: boolean
  code: string
  status: string
  createdAt: string
  expiresAt: string
  owner: {
    name: string
    birthDate?: string
    nameKana: string
    phone: string
    email: string | null
    address?: ReceptionAddress
  }
  dogs: PreReceptionDog[]
  dogCount: number
  totalAmount: number
  confirmedRules: string[]
  /** お客さまがスマートフォンで同意した、店の確認事項。 */
  fieldConsents?: FieldConsentAnswer[]
}

const configuredPublicAppUrl = import.meta.env.VITE_FIELD_CAFE_PUBLIC_APP_URL?.replace(/\/$/, '')

/**
 * お客さまのスマートフォンが開く事前受付の URL。店舗の QR に印刷する値で、
 * テナント ID は Field の公開会員登録と同じく秘密ではない（ADR-0004）。
 */
export const publicReceptionUrl = (storeId: string) =>
  `${configuredPublicAppUrl ?? 'https://fieldcafe.txcloud.app'}/r/${encodeURIComponent(storeId)}`

const configuredBaseUrl = import.meta.env.VITE_FIELD_CAFE_API_BASE_URL?.replace(/\/$/, '')
const apiBaseUrl = configuredBaseUrl ?? (import.meta.env.DEV ? '/api' : 'http://127.0.0.1:8080')

/** 在庫が足りなくて Field に断られたとき、どの商品がいくつ足りないか。 */
export interface StockShortage {
  productId?: string
  available: number
  requested: number
}

export class HttpApiError extends Error {
  constructor(public status: number, message: string, public code?: string, public stock?: StockShortage) { super(message) }
}

async function apiError(response: Response): Promise<Error> {
  const fallback = `受付サービスがエラーを返しました (${response.status})`
  try {
    const body = (await response.json()) as { message?: string; error?: string; stock?: StockShortage }
    return new HttpApiError(response.status, body.message ?? fallback, body.error, body.stock)
  } catch {
    return new HttpApiError(response.status, fallback)
  }
}

// Every call below is served by the Rust API, which forwards it to TACHYON
// Field. The browser never holds a Field token itself.
//
// スタッフ経路は匿名では通らない（ADR-0003）。誰として、どの店舗として送るかを
// ここで1か所だけ付ける。店舗を名乗る資格があるかは API が毎回確かめる。
async function request<T>(path: string, init?: RequestInit, includeStore = true, baseUrl = apiBaseUrl): Promise<T> {
  const store = includeStore ? currentStore() : null
  const headers = new Headers({ Accept: 'application/json' })
  if (init?.body) headers.set('Content-Type', 'application/json')
  for (const [name, value] of new Headers(init?.headers)) headers.set(name, value)

  const token = await accessToken()
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`)
  }
  if (includeStore && store?.id !== currentStore()?.id) {
    throw new Error('店舗が切り替わりました。現在の店舗でもう一度操作してください。')
  }
  if (store && !headers.has('x-operator-id')) {
    headers.set('x-operator-id', store.id)
  }

  const response = await fetch(`${baseUrl}${path}`, { ...init, headers })

  // 期限切れは画面全体の問題なので、個々の呼び出し元に判断させない。
  if (response.status === 401) {
    signOut()
    throw await apiError(response)
  }
  if (!response.ok) throw await apiError(response)
  const authorization = headers.get('Authorization')
  if (store && authorization && baseUrl === apiBaseUrl) signalBoard(path, init?.method, store.id, authorization)
  if (response.status === 204) return undefined as T
  return response.json() as Promise<T>
}

export interface TableQr {
  id: string
  storeId?: string | null
  storeName: string
  tableName: string | null
  tableNumber: string | null
  mode: string
  enabled: boolean
  requireStoreOrderingSettings?: boolean
}
export interface CreatedTableQr extends TableQr { publicToken: string }
export interface PhysicalOrderStore { id: string; name: string }
export interface OrderingInterval { weekday: number; start_minute: number; end_minute: number }
export interface StoreOrderingSettings { paused: boolean; timezone: string; intervals: OrderingInterval[]; revision: number }
export function getStoreOrderingSettings(storeId: string): Promise<StoreOrderingSettings | null> {
  return request(`/v1/order-stores/${encodeURIComponent(storeId)}/ordering-settings`)
}
export function putStoreOrderingSettings(storeId: string, settings: Omit<StoreOrderingSettings, 'revision'> & { expected_revision: number }): Promise<StoreOrderingSettings> {
  return request(`/v1/order-stores/${encodeURIComponent(storeId)}/ordering-settings`, { method: 'PUT', body: JSON.stringify(settings) })
}
export function listPhysicalOrderStores(): Promise<PhysicalOrderStore[]> { return request('/v1/order-stores') }
export function listTableQrs(): Promise<TableQr[]> { return request('/v1/table-qrs') }
export function createTableQr(input: { storeId: string; tableName: string; tableNumber: string }): Promise<CreatedTableQr> {
  return request('/v1/table-qrs', { method: 'POST', body: JSON.stringify(input) })
}
export function tableQrUrl(token: string): string {
  if (!/^[A-Za-z0-9_-]{22,512}$/u.test(token)) throw new Error('発行された QR の情報が正しくありません。')
  return `${configuredPublicAppUrl ?? 'https://fieldcafe.txcloud.app'}/o/${encodeURIComponent(token)}`
}
export function inspectTableVisitById(entryPointId: string): Promise<TableVisit> {
  return request('/api/order-staff/inspect', { method: 'POST', body: JSON.stringify({ entryPointId }) }, true, configuredPublicAppUrl ?? 'https://fieldcafe.txcloud.app')
}
export function endTableVisitById(entryPointId: string, visitId: string): Promise<{ ok: true }> {
  return request('/api/order-staff/end', { method: 'POST', body: JSON.stringify({ entryPointId, visitId }) }, true, configuredPublicAppUrl ?? 'https://fieldcafe.txcloud.app')
}

export function maintainTableQr(entryPointId: string, action: 'stop' | 'reissue' | 'recover'): Promise<{ ok?: true; publicToken?: string; warning?: string }> {
  return request(`/api/order-staff/${action}`, { method: 'POST', body: JSON.stringify({ entryPointId }) }, true, configuredPublicAppUrl ?? 'https://fieldcafe.txcloud.app')
}

export interface TableVisit {
  storeName: string
  tableName: string
  active: boolean
  visitId: string | null
  expiresAt: number | null
  members: number
  pending: boolean
}

export function inspectTableVisit(qrUrl: string): Promise<TableVisit> {
  return request('/api/order-staff/inspect', { method: 'POST', body: JSON.stringify({ qrUrl }) }, true,
    configuredPublicAppUrl ?? 'https://fieldcafe.txcloud.app')
}

export function endTableVisit(qrUrl: string, visitId: string): Promise<{ ok: true }> {
  return request('/api/order-staff/end', { method: 'POST', body: JSON.stringify({ qrUrl, visitId }) }, true,
    configuredPublicAppUrl ?? 'https://fieldcafe.txcloud.app')
}

/** 誰としてサインインしていて、どの店舗を扱えるか。店舗を選ぶ前に呼ぶ。 */
export async function fetchStores(): Promise<Store[]> {
  const { stores } = await request<{ stores: Store[] }>('/v1/session', undefined, false)
  return stores
}

function withQuery(path: string, params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') search.set(key, String(value))
  }
  const query = search.toString()
  return query ? `${path}?${query}` : path
}

export function fetchHealth(signal?: AbortSignal): Promise<HealthResponse> {
  return request<HealthResponse>('/healthz', { signal })
}

export async function fetchReceptionForm(signal?: AbortSignal): Promise<ReceptionForm> {
  const form = await request<ReceptionForm>('/v1/reception-form', { signal })
  if (!Array.isArray(form.receptionFields) || !Array.isArray(form.customFieldDefinitions)) {
    throw new Error('受付項目を読み込めませんでした。受付サービスを更新してから再接続してください。')
  }
  return form
}

export async function fetchReceptions(
  params: { limit?: number; customerId?: string; date?: string } = {},
  signal?: AbortSignal,
): Promise<ReceptionRecord[]> {
  const body = await request<{ receptions: ReceptionRecord[] }>(
    withQuery('/v1/receptions', params),
    { signal },
  )
  return body.receptions
}

export async function fetchReceptionPage(params: { limit?: number; date?: string; query?: string; beforeReceivedAt?: string; beforeId?: number }, signal?: AbortSignal): Promise<{ receptions: ReceptionRecord[]; hasMore: boolean }> {
  return request(withQuery('/v1/receptions', params), { signal })
}

/** Field の画面で直接登録され、Cafe の受付票がない利用受付。 */
export interface FieldDirectReception {
  usageReceptionId: string
  receivedAt: string
  customerId: string | null
  customerName: string
  dogNames: string[]
  note: string | null
}

export async function fetchFieldDirectReceptions(date: string, signal?: AbortSignal): Promise<FieldDirectReception[]> {
  const body = await request<{ receptions: FieldDirectReception[] }>(withQuery('/v1/receptions/field-direct', { date }), { signal })
  return body.receptions
}

export interface OrderCustomerAssignment { customerId: string | null; version: number }
export interface OrderCustomerChange { id: number; requestKey: string; expectedVersion: number; resultVersion: number; previousCustomerId: string | null; customerId: string | null; actorId: string; changed: boolean; createdAt: string }
export interface OrderCustomerHistory { items: OrderCustomerChange[]; hasMore: boolean }
export interface AssignOrderCustomerInput { confirmedReceptionId: number | null; expectedVersion: number; requestKey: string }
export function fetchOrderCustomer(orderId: string, signal?: AbortSignal): Promise<OrderCustomerAssignment> {
  return request(`/v1/orders/${encodeURIComponent(orderId)}/customer`, { signal })
}
export function fetchOrderCustomerHistory(orderId: string, beforeId?: number, signal?: AbortSignal): Promise<OrderCustomerHistory> {
  return request(withQuery(`/v1/orders/${encodeURIComponent(orderId)}/customer-history`, { limit: 50, beforeId }), { signal })
}
export function assignOrderCustomer(orderId: string, input: AssignOrderCustomerInput): Promise<OrderCustomerChange> {
  return request(`/v1/orders/${encodeURIComponent(orderId)}/customer`, { method: 'PUT', body: JSON.stringify(input) })
}

export async function fetchCustomers(
  params: { query?: string; limit?: number } = {},
  signal?: AbortSignal,
): Promise<CustomerRecord[]> {
  const body = await request<{ customers: CustomerRecord[] }>(
    withQuery('/v1/customers', params),
    { signal },
  )
  return body.customers
}

export function fetchCustomer(customerId: string, signal?: AbortSignal): Promise<CustomerDetail> {
  return request<CustomerDetail>(`/v1/customers/${encodeURIComponent(customerId)}`, { signal })
}

export interface ReceptionName { customerId: string; name: string }

export function lookupReceptionNames(contact: string, signal: AbortSignal): Promise<ReceptionName[]> {
  return request('/v1/receptions/customer-names', {
    method: 'POST', body: JSON.stringify({ contact }), signal,
  })
}

export function lookupReceptionCustomer(input: { contact: string; membership?: MembershipMatch } | { nameKana: string } | { dogName: string }, signal: AbortSignal): Promise<ReturningCustomer[]> {
  return request('/v1/receptions/customer-lookup', {
    method: 'POST', body: JSON.stringify(input), signal,
  })
}

/** 会員ナンバーだけの受付（スタッフ用）。お客さま向けの必須項目は聞かない。 */
export interface MemberNumberReceptionInput {
  requestKey: string
  memberNumber: string
  cardNumber?: string
  dogCount: number
  note?: string
}

export function createMemberNumberReception(input: MemberNumberReceptionInput): Promise<CreateReceptionResponse> {
  return request('/v1/receptions/member-number', { method: 'POST', body: JSON.stringify(input) })
}

export function fetchDashboard(signal?: AbortSignal): Promise<DashboardResponse> {
  return request<DashboardResponse>('/v1/dashboard', { signal })
}

/** Staff-only: persist a recoverable pending reception before a Field write. */
export async function validateReception(reception: CreateReceptionInput): Promise<void> {
  await request('/v1/receptions/validate', { method: 'POST', body: JSON.stringify(reception) })
}

export function stageStaffReception(reception: CreateReceptionInput): Promise<{ code: string }> {
  return request('/v1/pre-receptions', { method: 'POST', body: JSON.stringify(reception) })
}

/** この店舗で受付を待っている事前受付。 */
export async function fetchPreReceptions(signal?: AbortSignal): Promise<PreReceptionSummary[]> {
  const body = await request<{ preReceptions: PreReceptionSummary[] }>('/v1/pre-receptions', {
    signal,
  })
  return body.preReceptions
}

export function fetchPreReception(code: string, signal?: AbortSignal): Promise<PreReceptionSummary> {
  return request<PreReceptionSummary>(`/v1/pre-receptions/${encodeURIComponent(code)}`, { signal })
}

export function fetchPreReceptionResult(code: string): Promise<{ status: string; reception: ReceptionRecord | null }> {
  return request(`/v1/pre-receptions/${encodeURIComponent(code)}/result`)
}

/**
 * 受付コードを確定して Field に記録し、発行した受付票を返す。
 */
export function confirmPreReception(code: string, fieldConsents: FieldConsentAnswer[] = [], reception?: CreateReceptionInput): Promise<CreateReceptionResponse> {
  return request<CreateReceptionResponse>(`/v1/pre-receptions/${encodeURIComponent(code)}/confirm`, {
    method: 'POST',
    body: JSON.stringify({ fieldConsents, ...(reception ? { reception } : {}) }),
  })
}

export function recoverPreReception(code: string): Promise<CreateReceptionResponse> {
  return request<CreateReceptionResponse>(`/v1/pre-receptions/${encodeURIComponent(code)}/recover`, { method: 'POST' })
}

export interface MenuCategory {
  id: string
  name: string
}

export interface MenuEntry {
  imageUrls?: string[]
  id: string
  name: string
  description: string | null
  price: number
  categoryId: string | null
  /** False when Field counts this item's stock and none is left (在庫切れ). Missing means orderable. */
  orderable?: boolean
}

export interface Menu {
  categories: MenuCategory[]
  items: MenuEntry[]
}

/** Where an order came in. `kiosk` is Field's, never chosen on this screen. */
export type OrderChannel = 'self' | 'staff' | 'kiosk'

/** One line as chosen on the screen: ids and a note, never a price. */
export interface PlaceOrderLine {
  productId: string
  quantity: number
  variantId?: string
  optionIds?: string[]
  note?: string
}

export interface PlaceOrderInput {
  sessionId: string
  channel: OrderChannel
  fulfillmentMethod?: 'dine_in' | 'pickup'
  tableNumber?: string
  customerName?: string
  confirmedReceptionId?: number
  /** 受付の飲食割引券を使うか。省略時は使う。 */
  applyMealVoucher?: boolean
  items: PlaceOrderLine[]
  /** 客層（性別×年齢層ごとの人数）。スタッフの注文でだけ送る。 */
  guestCounts?: GuestCount[]
  /** 来店区分（新規／既存）。スタッフの注文でだけ送る。 */
  visitType?: VisitType
  /** 注文を受けた店舗（`sto_…`）。スタッフの注文でだけ送る。 */
  storeId?: string
}

export type VisitType = 'new' | 'repeat'

export interface GuestCount {
  gender: 'male' | 'female'
  ageBand: 'child' | '10s' | '20s' | '30s' | '40s' | '50s' | '60plus'
  count: number
}

export interface OrderItem {
  /** 注文の品目の ID。「出した」を付けるときに送る。古いサーバーでは空。 */
  itemId?: string
  productId: string
  name: string
  quantity: number
  amount: number
  /** The size or kind chosen, by name. */
  variantName: string | null
  /** Toppings and the like, by name. */
  options: string[]
  note: string | null
}

export interface ServingPart {
  id: string
  name: string
  served: boolean
}

export interface ServingStatus {
  servedItemIds: string[]
  servingParts?: Record<string, ServingPart[]>
}

export interface Order {
  orderId: string
  orderNumber?: string
  status: string
  paymentStatus: string
  fulfillmentMethod?: 'dine_in' | 'pickup' | null
  channel: OrderChannel | null
  tableNumber: string | null
  customerName: string | null
  customerId?: string | null
  /** 注文が属する店舗（`sto_…`）。店舗を選ばずに入れた注文は null。 */
  storeId?: string | null
  customerLinkStatus?: 'confirmed' | 'unconfirmed'
  totalAmount: number
  /** Field の値引き額（円）。 */
  discountAmount?: number
  counterDiscountName?: string
  /** 飲食割引券: applied=値引き済み, used=使用済み, expired=受付日以外。 */
  mealVoucherStatus?: 'applied' | 'used' | 'expired'
  placedAt: string
  /** When Field last touched it; the queue polls for anything newer. */
  updatedAt: string
  items: OrderItem[]
  /** 注文ボードで最後に進めた段階。無ければ状態から決める（`boardStages.ts`）。 */
  boardStageId?: string | null
  /** 注文ボードで「出した」にした品目の ID。 */
  servedItemIds?: string[]
  /** 読み直し待ちの間は、セットを単品として出さない。 */
  servingUnavailable?: boolean
  /** セットの明細ごとの提供チェック。本体が先頭。 */
  servingParts?: Record<string, ServingPart[]>
}

/** A size or kind of one product. `priceDelta` is whole yen on the list price. */
export interface SelectionVariant {
  id: string
  name: string
  priceDelta: number
}

export interface SelectionOption {
  id: string
  name: string
  priceDelta: number
}

export interface SelectionGroup {
  id: string
  name: string
  selectionType: 'single' | 'multiple'
  required: boolean
  minSelect: number
  maxSelect: number
  options: SelectionOption[]
}

/** Everything a product offers to choose from. Empty for a plain item. */
export interface ProductSelections {
  variants: SelectionVariant[]
  optionGroups: SelectionGroup[]
}

/** Editable ERP choices; IDs are distinct from storefront IDs. */
export interface OptionGroupInput {
  id?: string
  /** 選択肢セット（opp_…）から当てたまとまり。中身はセットの画面で直す。 */
  presetId?: string | null
  name: string
  selectionType: 'single' | 'multiple'
  required: boolean
  minSelect?: number
  maxSelect?: number
  status?: string
  options: { id?: string; name: string; priceDelta: number; currency?: string | null; status?: string }[]
}

export interface EditableOptionGroup {
  id: string
  /** 選択肢セット（opp_…）から当てたまとまりなら、そのセット。 */
  presetId?: string | null
  name: string
  selectionType: 'single' | 'multiple'
  minSelect: number
  maxSelect: number
  status: string
  options: { id: string; name: string; priceDelta: number; currency: string | null; status: string }[]
}

// Field's pickup lifecycle, in the order a cafe walks through it.
export type OrderTransition = 'confirm' | 'prepare' | 'ready' | 'pickup' | 'cancel' | 'refund'

export interface MenuItem {
  imageUrls?: string[]
  id: string
  name: string
  description: string | null
  price: number
  category: string | null
  published: boolean
  // Published and projected into the storefront. False for a row saved
  // before Field projected the master; one more save links it.
  orderable: boolean
  /** The storefront product Field sells this row as, once projected. */
  storefrontProductId: string | null
  /** 販売開始日時 (RFC 3339)。期間限定メニュー。null・省略は開始の制限なし。 */
  saleStartsAt?: string | null
  /** 販売終了日時 (RFC 3339、この時刻を含まない)。null・省略は終了の制限なし。 */
  saleEndsAt?: string | null
}

export interface MenuItemInput {
  name: string
  description?: string | null
  price: number
  category?: string | null
  published: boolean
  /**
   * Sizes and toppings. Leave out to keep whatever Field has; send an empty
   * list to remove every choice. Field has no route that reads these back
   * with their own ids, so a save that includes them replaces the set.
   */
  optionGroups?: OptionGroupInput[]
  /**
   * 種類（ブルーベリー・キウイなど）。省略は据え置き。Field は送った行だけを足す・直すので、
   * 外すものは status: ARCHIVED で送る。
   */
  variants?: VariantInput[]
  /** 販売期間。省略は据え置き、null は制限を外す。 */
  saleStartsAt?: string | null
  saleEndsAt?: string | null
}

export interface VariantInput {
  /** 登録済みの行。新しい行は省略し、Cafe API が採番する。 */
  id?: string
  code?: string
  name: string
  /** この種類の値段（円）。null はメニューの価格と同じ。 */
  price: number | null
  status: 'ACTIVE' | 'ARCHIVED'
}

/** `GET /v1/menu/items/{id}/variants` の 1 行。`unitAmount` はこの種類の値段（円）。 */
export interface EditableVariant {
  id: string
  code: string
  name: string
  status: string
  unitAmount: number | null
  currency: string | null
}

export interface ProductAvailability { soldOut: boolean }

function validateProductAvailability(value: unknown): ProductAvailability {
  if (!value || typeof value !== 'object' || typeof (value as ProductAvailability).soldOut !== 'boolean') {
    throw new Error('売切れ設定を読み取れませんでした。')
  }
  return value as ProductAvailability
}

export async function getProductAvailability(productId: string): Promise<ProductAvailability> {
  return validateProductAvailability(await request(`/v1/menu/products/${encodeURIComponent(productId)}/availability`))
}

export async function putProductAvailability(productId: string, soldOut: boolean): Promise<ProductAvailability> {
  return validateProductAvailability(await request(`/v1/menu/products/${encodeURIComponent(productId)}/availability`, {
    method: 'PUT', body: JSON.stringify({ soldOut }),
  }))
}

/**
 * 注文画面のメニュー。`staff` は、お客さまのメニューに公開していない商品
 * （ドッグランの利用コースなど）も返す。その商品の id は商品マスタのもの（`prod_…`）。
 */
export function fetchMenu(signal?: AbortSignal, scope?: 'staff'): Promise<Menu> {
  return request<Menu>(scope ? `/v1/menu?scope=${scope}` : '/v1/menu', { signal })
}

export interface RecommendationInput {
  cart: { name: string; category?: string; quantity: number }[]
  candidates: { id: string; name: string; category?: string; description?: string; price: number }[]
  guestCount?: number
}

/**
 * 注文入力の「おすすめ」。入力中の注文・時刻・人数から、次に頼まれそうな商品を
 * AI（Tachyon の Decision API）が選ぶ。AI が使えないときは空の一覧が返る。
 */
export function fetchRecommendations(input: RecommendationInput, signal?: AbortSignal): Promise<string[]> {
  return request<{ items: { id: string }[] }>('/v1/menu/recommendations', {
    method: 'POST', body: JSON.stringify(input), signal,
  }).then((body) => body.items.map((item) => item.id))
}

export function placeOrder(input: PlaceOrderInput): Promise<Order> {
  return request<Order>('/v1/orders', { method: 'POST', body: JSON.stringify(input) })
}

export function fetchOrders(scope: 'open' | 'all' = 'open', signal?: AbortSignal): Promise<Order[]> {
  return request<{ orders: Order[] }>(`/v1/orders?scope=${scope}`, { signal }).then(
    (body) => body.orders,
  )
}

/**
 * Orders Field has touched at or after `updatedAfter`, closed ones included
 * so the queue can drop them. The bound is inclusive at second precision,
 * so the caller merges by id rather than appending.
 */
export function fetchOrderChanges(updatedAfter: string, signal?: AbortSignal): Promise<Order[]> {
  return request<{ orders: Order[] }>(withQuery('/v1/orders', { updatedAfter }), { signal }).then(
    (body) => body.orders,
  )
}

function normalizeSelections(body: Partial<ProductSelections> | null | undefined): ProductSelections {
  return {
    variants: Array.isArray(body?.variants) ? body.variants : [],
    optionGroups: Array.isArray(body?.optionGroups) ? body.optionGroups : [],
  }
}

/** The choices behind one item on the order screens, by storefront id. */
export function fetchProductSelections(productId: string, signal?: AbortSignal): Promise<ProductSelections> {
  return request<ProductSelections>(`/v1/menu/selections/${encodeURIComponent(productId)}`, {
    signal,
  }).then(normalizeSelections)
}

/** The choices a master row currently offers, for the menu screen to edit. */
export async function fetchMenuItemVariants(itemId: string, signal?: AbortSignal): Promise<EditableVariant[]> {
  const body = await request<unknown>(`/v1/menu/items/${encodeURIComponent(itemId)}/variants`, { signal })
  if (!Array.isArray(body)) throw new Error('種類を読み取れませんでした。')
  return body as EditableVariant[]
}

export function fetchMenuItemSelections(itemId: string, signal?: AbortSignal): Promise<EditableOptionGroup[]> {
  return request<EditableOptionGroup[]>(`/v1/menu/items/${encodeURIComponent(itemId)}/selections`, { signal }).then((groups) => {
    if (!Array.isArray(groups) || groups.some((group) => !group.id || !Array.isArray(group.options) || group.options.some((option) => !option.id))) {
      throw new Error('選択肢のデータを読み取れませんでした。もう一度編集してください。')
    }
    return groups
  })
}

/** 店の注文ボードの段階。 */
export function fetchOrderBoard(signal?: AbortSignal): Promise<BoardSettings> {
  return request<unknown>('/v1/order-board', { signal }).then(boardSettingsFrom)
}

export function saveOrderBoard(stages: BoardStage[], expectedRevision: number, groups?: ItemGroup[], servingChecklists?: BoardSettings['servingChecklists']): Promise<BoardSettings> {
  return request<unknown>('/v1/order-board', { method: 'PUT', body: JSON.stringify({ stages, groups, servingChecklists, expectedRevision }) }).then(boardSettingsFrom)
}

/** 1 つのメニューの提供チェックだけを変える。直前の設定を読み、ほかのメニューや段階は残す。 */
export async function saveServingChecklist(productId: string, setting: ServingChecklistSettings): Promise<void> {
  const latest = await fetchOrderBoard()
  if (!latest.servingChecklists) throw new Error('提供チェックの設定を読み取れませんでした。')
  const lists = { ...latest.servingChecklists }
  if (setting.includedItems.length || setting.checkOptions) lists[productId] = setting
  else delete lists[productId]
  await saveOrderBoard(latest.stages, latest.revision, latest.groups, lists)
}

/**
 * 注文を次の段階へ進める。`fromStageId` は画面に出ていた段階で、ほかの端末が
 * 先に進めていたら、進めずに今の注文を返す。
 */
export function advanceBoardStage(orderId: string, fromStageId: string): Promise<Order> {
  return request<Order>(`/v1/orders/${encodeURIComponent(orderId)}/board-advance`, { method: 'POST', body: JSON.stringify({ fromStageId }) })
}

/** 注文の品目 1 つを「出した」にする、または取り消す。今の「出した」品目を返す。 */
export function markItemServed(orderId: string, itemId: string, served: boolean, partId?: string): Promise<ServingStatus> {
  return request<ServingStatus>(`/v1/orders/${encodeURIComponent(orderId)}/board-served`, { method: 'POST', body: JSON.stringify({ itemId, partId, served }) })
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

type UploadedPhoto = { itemId: string; storeId: string | undefined; storageKey: string }
const uploadedPhotos = new WeakMap<File, UploadedPhoto>()

/** Keep confirmed PUTs for retrying confirmation without uploading a second copy. */
export async function uploadMenuPhoto(itemId: string, photo: File): Promise<MenuItem> {
  if (!['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(photo.type) || photo.size === 0 || photo.size > 10 * 1024 * 1024) {
    throw new Error('写真は10MB以下のJPEG・PNG・WebP・GIFを選んでください。')
  }
  const storeId = currentStore()?.id
  const path = `/v1/menu/items/${encodeURIComponent(itemId)}/images`
  let uploaded = uploadedPhotos.get(photo)
  if (!uploaded || uploaded.itemId !== itemId || uploaded.storeId !== storeId) {
    const pending = await request<{ uploadUrl: string; storageKey: string }>(`${path}/upload-url`, {
      method: 'POST', body: JSON.stringify({ contentType: photo.type, size: photo.size }),
    })
    // Signed storage URLs authenticate themselves. Do not send the user token to storage.
    const response = await fetch(pending.uploadUrl, {
      method: 'PUT', headers: { 'Content-Type': photo.type }, body: photo, credentials: 'omit',
    })
    if (!response.ok) throw new Error('写真をアップロードできませんでした。もう一度保存してください。')
    uploaded = { itemId, storeId, storageKey: pending.storageKey }
    uploadedPhotos.set(photo, uploaded)
  }
  if (currentStore()?.id !== storeId) throw new Error('店舗が切り替わりました。元の店舗で写真を追加し直してください。')
  const item = await request<MenuItem>(`${path}/confirm`, {
    method: 'POST', body: JSON.stringify({ storageKey: uploaded.storageKey }),
  })
  uploadedPhotos.delete(photo)
  return item
}

export function deleteMenuItem(itemId: string): Promise<void> {
  return request<void>(`/v1/menu/items/${itemId}`, { method: 'DELETE' })
}

export interface PostalAddress {
  state: string
  city: string
  address1: string
}

export async function fetchPostalAddresses(postalCode: string, signal: AbortSignal): Promise<PostalAddress[]> {
  const response = await request<{ items: PostalAddress[] }>(withQuery('/v1/postal-code-addresses', { postalCode }), { signal })
  return response.items.map(({ state, city, address1 }) => ({ state, city, address1 }))
}

export interface ReceptionMembershipView {
  activePlan: { id: string; name: string; description: string | null; active: boolean } | null
  subjects: { id: string; subjectType: string; name: string; archived: boolean }[]
  credentials: { id: string; subjectId: string | null; kind: string; label: string; issuedOn: string | null; expiresOn: string | null; verifiedAt: string | null; archived: boolean; updatedAt?: string | null }[]
}
export function fetchReceptionMembership(customerId: string, signal?: AbortSignal): Promise<ReceptionMembershipView> {
  return request(`/v1/reception-membership/customers/${encodeURIComponent(customerId)}`, { signal })
}

export async function fetchMatchingDogs(customerId: string, names: string[], signal: AbortSignal): Promise<ReceptionMembershipView> {
  const subjects = await request<ReceptionMembershipView['subjects']>(
    `/v1/reception-membership/customers/${encodeURIComponent(customerId)}/dog-matches`,
    { method: 'POST', body: JSON.stringify({ names }), signal },
  )
  return { activePlan: null, subjects, credentials: [] }
}

export function reviewReceptionCredential(customerId: string, credentialId: string, input: {
  expectedUpdatedAt: string
  issuedOn: string | null
  expiresOn: string
}, signal?: AbortSignal): Promise<ReceptionMembershipView> {
  return request(`/v1/reception-membership/customers/${encodeURIComponent(customerId)}/credentials/${encodeURIComponent(credentialId)}/review`, {
    method: 'POST', body: JSON.stringify(input), signal,
  })
}

/** One menu line read off a photo. Every field is a candidate to confirm. */
export interface ExtractedMenuItem {
  name: string
  price: number | null
  category: string | null
  description: string | null
}

/** Sends the photo as the raw body; Field's OCR reads it as the staff member. */
export function extractMenuItems(photo: Blob): Promise<ExtractedMenuItem[]> {
  return request<{ candidates: ExtractedMenuItem[] }>('/v1/menu/extract', {
    method: 'POST',
    body: photo,
    headers: { 'Content-Type': photo.type || 'image/jpeg' },
  }).then((body) => body.candidates)
}

export interface CounterOrder {
  storeId: string; counterMethod?: 'cash' | 'card' | 'qr' | 'other' | null;
  version: number; total: number; refunded: number; paymentStatus: string; paymentMethod: string | null; status: string
  items: { itemId: string; productId: string; name: string; quantity: number; unitPrice: number }[]
  change?: number
  /** 値引き前の金額・値引き（クーポン込み）・手で入れた値引き。古い Field は返さないので、無ければ値引きなし。 */
  subtotal?: number; discount?: number; manualDiscount?: number
  registeredDiscount?: { rule: { name: string } }
}
export type CounterAction = 'amend' | 'counter-payment' | 'counter-refund' | 'counter-discount'
export interface CounterCommand {
  /** 値引き（counter-discount）では送らない。 */
  requestKey: string; expectedVersion: number; reason: string; amount?: number; method?: 'cash' | 'card' | 'qr' | 'other'
  items?: { itemId: string; quantity: number }[]
  /** 値引きは円（100 万倍にしない）か % のどちらか 1 つ。どちらも無ければ手で入れた値引きを外す。 */
  discountYen?: number; discountPercent?: number
}
export interface CounterDay { date: string; cash: number; other: number; refundCash: number; refundOther: number; netCash: number; netTotal: number; paymentCount: number; closed: boolean; countedCash: number | null }
export const getCounterOrder = (id: string): Promise<CounterOrder> => request(`/v1/orders/${encodeURIComponent(id)}/counter`)
export const commandCounterOrder = (id: string, action: CounterAction, body: CounterCommand): Promise<CounterOrder> => request(`/v1/orders/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: JSON.stringify(body) })
export const getCounterDay = (date: string, storeId = ''): Promise<CounterDay> => request(`/v1/counter/day?date=${encodeURIComponent(date)}&store_id=${encodeURIComponent(storeId)}`)
export const closeCounterDay = (body: { date: string; storeId: string; requestKey: string; countedCash: number; reason: string }): Promise<CounterDay> => request('/v1/counter/close', { method: 'POST', body: JSON.stringify(body) })

export const fetchCounterOrders = (): Promise<{ orders: Order[] }> => request('/v1/counter/orders')

export interface CredentialDates {
  issuedOn: string | null
  expiresOn: string | null
  expiryAbsent: boolean
  vaccineType?: VaccineCertificateType
  details?: CertificateDetails
  issue?: CredentialReadingIssue
}

export type VaccineCertificateType = 'rabies' | 'combination_vaccination'

export interface CertificateDetails {
  ownerName?: string
  ownerNameKana?: string
  ownerBirthDate?: string
  dogName?: string
  dogBirthDate?: string
  ownerPhone?: string
  ownerAddress?: { postalCode: string; state: string; city: string; address1: string; address2?: string }
  dogBreed?: string
  dogSex?: 'male' | 'female'
}

export interface CredentialReadingIssue {
  code: 'notCertificate' | 'expiryUnreadable' | 'expiryAbsent'
  reasonJa?: string | null
  reasonEn?: string | null
}

export async function extractCredentialDates(photo: Blob, signal?: AbortSignal, includeDetails = false): Promise<CredentialDates> {
  const scan = await request<CredentialDates>(`/v1/reception-credentials/extract${includeDetails ? '?includeDetails=true' : ''}`, {
    method: 'POST',
    body: photo,
    headers: { 'Content-Type': photo.type || 'image/jpeg' },
    signal,
  })
  // Older servers returned a calculated date when the certificate had no printed expiry.
  if (scan.expiryAbsent) return { ...scan, expiresOn: null, issue: { ...scan.issue, code: 'expiryAbsent' } }
  return scan
}

export interface OrderAppearanceSettings {
  layout: 'cards' | 'list' | 'categories' | 'large'
  palette: 'standard' | 'warm' | 'forest' | 'blue'
  revision: number
}
export function fetchOrderAppearance(signal?: AbortSignal): Promise<OrderAppearanceSettings> {
  return request('/v1/order-appearance', { signal, cache: 'no-store' })
}
export function putOrderAppearance(settings: Omit<OrderAppearanceSettings, 'revision'> & { expectedRevision: number }): Promise<OrderAppearanceSettings> {
  return request('/v1/order-appearance', { method: 'PUT', body: JSON.stringify(settings) })
}
