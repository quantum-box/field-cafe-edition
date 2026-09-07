import { fetchPostalAddresses } from './api'
export type { PostalAddress } from './api'

export const normalizePostalCode = (value: string) => value.normalize('NFKC').trim().replace(/^(\d{3})-(\d{4})$/, '$1$2')

export const lookupPostalAddress = fetchPostalAddresses
