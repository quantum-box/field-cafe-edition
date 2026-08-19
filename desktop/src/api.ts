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
