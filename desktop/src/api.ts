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
}

export interface ReceptionForm {
  courses: Course[]
  rules: Rule[]
  limits: Limits
}

export type DogSex = 'male' | 'female'

export interface ReceptionOwnerInput {
  name: string
  nameKana: string
  phone: string
  email?: string
  address?: string
}

export interface ReceptionDogInput {
  name: string
  breed: string
  ageYears: number
  sex: DogSex
}

export interface CreateReceptionInput {
  owner: ReceptionOwnerInput
  dogs: ReceptionDogInput[]
  confirmedRules: string[]
}

export interface DogRecord {
  dogId: number
  name: string
  breed: string
  ageYears: number
  sex: DogSex
}

export interface CustomerRef {
  customerId: number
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
  customer: CustomerRef
  dogs: DogRecord[]
}

export interface CreateReceptionResponse extends ReceptionRecord {
  status: 'accepted'
}

export interface CustomerRecord {
  customerId: number
  name: string
  nameKana: string
  phone: string
  email: string | null
  address: string | null
  createdAt: string
  updatedAt: string
  visitCount: number
  lastVisitedAt: string | null
  totalAmount: number
  dogs: DogRecord[]
}

export interface CustomerDetail extends CustomerRecord {
  receptions: ReceptionRecord[]
}

export interface DashboardResponse {
  businessDate: string
  today: {
    receptionCount: number
    dogCount: number
    totalAmount: number
  }
  customerCount: number
  newCustomerCount: number
}

const configuredBaseUrl = import.meta.env.VITE_FIELD_CAFE_API_BASE_URL?.replace(/\/$/, '')
const apiBaseUrl = configuredBaseUrl ?? (import.meta.env.DEV ? '/api' : 'http://127.0.0.1:8080')

async function apiError(response: Response): Promise<Error> {
  const fallback = `受付サービスがエラーを返しました (${response.status})`
  try {
    const body = (await response.json()) as { message?: string }
    return new Error(body.message ?? fallback)
  } catch {
    return new Error(fallback)
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${apiBaseUrl}${path}`, {
    ...init,
    headers: { Accept: 'application/json', ...init?.headers },
  })

  if (!response.ok) throw await apiError(response)
  return response.json() as Promise<T>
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

export function fetchReceptionForm(signal?: AbortSignal): Promise<ReceptionForm> {
  return request<ReceptionForm>('/v1/reception-form', { signal })
}

export function createReception(input: CreateReceptionInput): Promise<CreateReceptionResponse> {
  return request<CreateReceptionResponse>('/v1/receptions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
}

export async function fetchReceptions(
  params: { limit?: number; customerId?: number; date?: string } = {},
  signal?: AbortSignal,
): Promise<ReceptionRecord[]> {
  const body = await request<{ receptions: ReceptionRecord[] }>(
    withQuery('/v1/receptions', params),
    { signal },
  )
  return body.receptions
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

export function fetchCustomer(customerId: number, signal?: AbortSignal): Promise<CustomerDetail> {
  return request<CustomerDetail>(`/v1/customers/${customerId}`, { signal })
}

export function fetchDashboard(signal?: AbortSignal): Promise<DashboardResponse> {
  return request<DashboardResponse>('/v1/dashboard', { signal })
}
