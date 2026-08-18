export interface HealthResponse {
  status: string
  service: string
}

const configuredBaseUrl = import.meta.env.VITE_FIELD_CAFE_API_BASE_URL?.replace(/\/$/, '')
const apiBaseUrl = configuredBaseUrl ?? (import.meta.env.DEV ? '/api' : 'http://127.0.0.1:8080')

export async function fetchHealth(signal?: AbortSignal): Promise<HealthResponse> {
  const response = await fetch(`${apiBaseUrl}/healthz`, {
    headers: { Accept: 'application/json' },
    signal,
  })

  if (!response.ok) {
    throw new Error(`API returned ${response.status}`)
  }

  return response.json() as Promise<HealthResponse>
}
