/**
 * What the reception screens are allowed to ask the server for (ADR-0004).
 *
 * The phone never talks to the Field Cafe API itself: these server functions
 * run in the Worker, forward the guest's input to the API's anonymous
 * pre-reception routes, and turn the answer into a screen or a not-found.
 * There is no session here — a pre-reception is a single POST that comes back
 * with a code, and the code is all the phone keeps.
 */
import { notFound } from '@tanstack/react-router'
import { createServerFn } from '@tanstack/react-start'
import { setResponseHeader, setResponseStatus } from '@tanstack/react-start/server'
import { env } from 'cloudflare:workers'

import {
  normalizePreReception,
  normalizeReceptionForm,
  type DogInput,
  type OwnerAddressInput,
  type OwnerInput,
  type PreReception,
  type PreReceptionInput,
  type ReceptionForm,
} from '../reception/contract'
import { isTenantId } from '../reception/form'
import { validBirthDate } from '../../../../../shared/reception-prefill'
import { PublicOrderApiError, requestJson, trimOrigin } from './upstream'

const MAX_TEXT = 254
const MAX_DOGS = 10
const MAX_RULES = 20

function cafeApiBaseUrl(): string {
  return trimOrigin(env.FIELD_CAFE_API_BASE_URL, '受付サービスが準備中です。')
}

/**
 * `upstream.ts` words its transport failures for the order screens. The API's
 * own messages are Japanese and pass through untouched; only the cases where
 * the API never answered are reworded here.
 */
function receptionWording(error: PublicOrderApiError): PublicOrderApiError {
  switch (error.code) {
    case 'upstream_unavailable':
      return new PublicOrderApiError(
        error.status,
        error.code,
        '受付サービスに接続できません。しばらくしてからもう一度お試しください。',
      )
    case 'invalid_upstream_response':
    case 'upstream_response_too_large':
      return new PublicOrderApiError(error.status, error.code, '受付サービスの応答を読み取れません。')
    default:
      return error
  }
}

async function callCafeApi(path: string, init: RequestInit = {}): Promise<unknown> {
  const headers = new Headers({ Accept: 'application/json' })
  if (init.body !== undefined) headers.set('Content-Type', 'application/json')
  try {
    return await requestJson(`${cafeApiBaseUrl()}${path}`, { ...init, headers })
  } catch (error) {
    throw error instanceof PublicOrderApiError ? receptionWording(error) : error
  }
}

function exposeError(error: unknown): never {
  if (error instanceof PublicOrderApiError) {
    setResponseStatus(error.status)
    throw new Error(error.message)
  }
  throw error
}

function requireTenant(data: { tenantId: string }): { tenantId: string } {
  const tenantId = typeof data?.tenantId === 'string' ? data.tenantId.trim() : ''
  if (!isTenantId(tenantId)) throw notFound()
  return { tenantId }
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label}を入力してください。`)
  const trimmed = value.trim()
  if (trimmed.length > MAX_TEXT) throw new Error(`${label}は${MAX_TEXT}文字以内で入力してください。`)
  return trimmed
}

function validateBirthDate(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const date = text(value, label)
  if (!validBirthDate(date)) {
    throw new Error(`${label}をご確認ください。`)
  }
  return date
}

/**
 * Passes an address on only in the shape the API takes. Whether the store
 * requires one is the API's call: it reads the store's settings itself.
 */
function validateAddress(value: unknown): OwnerAddressInput | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object') throw new Error('住所の入力内容をご確認ください。')
  const address = value as Record<string, unknown>
  const address2 =
    address.address2 === undefined || address.address2 === null ? '' : text(address.address2, '建物名・部屋番号')
  const optionalText = (value: unknown, label: string) => value === undefined || value === null ? '' : text(value, label)
  return {
    country: optionalText(address.country, '国') || 'JP',
    postalCode: optionalText(address.postalCode, '郵便番号'),
    state: optionalText(address.state, '都道府県'),
    city: text(address.city, '市区町村'),
    address1: text(address.address1, '番地'),
    ...(address2 ? { address2 } : {}),
  }
}

function validateOwner(value: unknown): OwnerInput {
  const owner = value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  const email = owner.email === undefined || owner.email === null ? '' : text(owner.email, 'メールアドレス')
  const address = validateAddress(owner.address)
  return {
    name: text(owner.name, 'お名前'),
    nameKana: text(owner.nameKana, 'ふりがな'),
    phone: text(owner.phone, '電話番号'),
    birthDate: validateBirthDate(owner.birthDate, '生年月日'),
    ...(email ? { email } : {}),
    ...(address ? { address } : {}),
  }
}

function validateDogs(value: unknown): DogInput[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_DOGS) {
    throw new Error('愛犬の情報を入力してください。')
  }
  return value.map((entry, index) => {
    const dog = entry !== null && typeof entry === 'object' ? (entry as Record<string, unknown>) : {}
    const position = index + 1
    const ageYears = typeof dog.ageYears === 'number' ? Math.trunc(dog.ageYears) : Number.NaN
    if (!Number.isSafeInteger(ageYears)) throw new Error(`${position}頭目の年齢をご確認ください。`)
    const sex = dog.sex === 'male' || dog.sex === 'female' ? dog.sex : null
    if (!sex) throw new Error(`${position}頭目の性別を選択してください。`)
    return {
      name: text(dog.name, `${position}頭目の愛犬のお名前`),
      breed: text(dog.breed, `${position}頭目の犬種`),
      birthDate: validateBirthDate(dog.birthDate, `${position}頭目の愛犬の誕生日`),
      ageYears,
      sex,
    }
  })
}

function validateSubmission(data: PreReceptionInput & { tenantId: string }): PreReceptionInput & {
  tenantId: string
} {
  if (!data || typeof data !== 'object') throw new Error('受付内容が正しくありません。')
  const { tenantId } = requireTenant(data)
  const confirmedRules = Array.isArray(data.confirmedRules)
    ? data.confirmedRules.filter((rule): rule is string => typeof rule === 'string').slice(0, MAX_RULES)
    : []
  return {
    tenantId,
    owner: validateOwner(data.owner),
    dogs: validateDogs(data.dogs),
    confirmedRules,
    ...(data.returningVisit === true ? { returningVisit: true } : {}),
  }
}

/** The store's name and the reception form, or a not-found for a URL that names no store. */
export const bootstrapReception = createServerFn({ method: 'GET' })
  .validator(requireTenant)
  .handler(async ({ data }): Promise<ReceptionForm> => {
    try {
      setResponseHeader('Cache-Control', 'no-store')
      return normalizeReceptionForm(
        await callCafeApi(`/v1/public/reception/${encodeURIComponent(data.tenantId)}`),
      )
    } catch (error) {
      if (error instanceof PublicOrderApiError && (error.status === 404 || error.status === 410)) {
        setResponseStatus(error.status)
        throw notFound()
      }
      exposeError(error)
    }
  })

/** Hands the guest's input to the API and comes back with the code to show. */
export const submitPreReception = createServerFn({ method: 'POST' })
  .validator(validateSubmission)
  .handler(async ({ data }): Promise<PreReception> => {
    const { tenantId, ...input } = validateSubmission(data)
    try {
      setResponseHeader('Cache-Control', 'no-store')
      return normalizePreReception(
        await callCafeApi(`/v1/public/reception/${encodeURIComponent(tenantId)}/pre-receptions`, {
          method: 'POST',
          body: JSON.stringify(input),
        }),
      )
    } catch (error) {
      exposeError(error)
    }
  })
