import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { compactDomesticPhone } from '../../shared/international-contact'
import { PHONE_LOOKUP_DELAY_MS, phoneForLookup } from './receptionForm'
import { fetchReceptionForm, lookupReceptionCustomer, type Limits, type MembershipMatch, type ReturningCustomer } from './api'
import { useReceptionNames } from './useReceptionNames'
import { ChoiceSelect } from './ChoiceSelect'
import { formatDateTime } from './format'

const METHODS = [
  { value: 'contact', label: '連絡先のみ' },
  { value: 'nameKana', label: 'フリガナのみ' },
  { value: 'dogNameOnly', label: '愛犬の名前のみ' },
  { value: 'dogName', label: '愛犬の名前で会員照合' },
  { value: 'memberNumber', label: '会員番号で会員照合' },
] as const

export function ReceptionPhoneSearch({ onSelect }: { onSelect: (customer: ReturningCustomer) => void }) {
  const [phone, setPhone] = useState('')
  const [limits, setLimits] = useState<Limits>()
  const [unavailable, setUnavailable] = useState(false)
  const [manual, setManual] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    void fetchReceptionForm(controller.signal).then(form => {
      if (!controller.signal.aborted) setLimits(form.limits)
    }).catch(() => { if (!controller.signal.aborted) setUnavailable(true) })
    return () => controller.abort()
  }, [])
  const number = limits && !manual ? phoneForLookup(phone, limits) : ''
  const { names, error, retry } = useReceptionNames(number)
  return <section className="record-panel reception-phone-search" aria-label="電話番号で受付">
    <div className="reception-phone-row">
      {!manual && <label>電話番号
        <input type="tel" autoComplete="off" placeholder="09012345678" value={phone} onChange={event => setPhone(compactDomesticPhone(event.target.value))} />
      </label>}
      <button type="button" className="back-button" onClick={() => setManual(!manual)}>
        {manual ? '電話番号で受付に戻る' : 'ほかの方法で検索'}
      </button>
    </div>
    {manual ? <ReturningCustomerLookup limits={limits} onSelect={onSelect} /> : <>
      {unavailable && <p role="alert">電話番号の自動照合が使えません。「ほかの方法で検索」をお使いください。</p>}
      {error && <p role="alert">電話番号を確認できませんでした。<button type="button" className="back-button" onClick={retry}>再試行</button></p>}
      {names.length > 0 && <div className="reception-phone-names" aria-live="polite">
        {names.map(({ customerId, name }) => <button type="button" className="refresh-button" key={customerId}
          onClick={() => onSelect({ customerId, owner: { name, nameKana: '', phone: number }, dogs: [], lastVisitedAt: null })}>{name}</button>)}
      </div>}
    </>}
  </section>
}

export default function ReturningCustomerLookup({ onSelect, initialContact = '', initialNameKana = '', limits }: {
  onSelect: (customer: ReturningCustomer) => void
  limits?: Limits
  initialContact?: string
  initialNameKana?: string
}) {
  const [contact, setContact] = useState(initialContact)
  const [nameKana, setNameKana] = useState(initialNameKana)
  const [dogName, setDogName] = useState('')
  const [method, setMethod] = useState<'contact' | 'nameKana' | 'dogNameOnly' | MembershipMatch['by']>(initialNameKana ? 'nameKana' : 'contact')
  const [verification, setVerification] = useState('')
  const [results, setResults] = useState<ReturningCustomer[] | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [fetchedLimits, setPhoneLimits] = useState<Limits>()
  const phoneLimits = limits ?? fetchedLimits
  const activeRequest = useRef<AbortController | null>(null)
  useEffect(() => {
    if (limits) return
    const controller = new AbortController()
    void fetchReceptionForm(controller.signal).then(form => {
      if (!controller.signal.aborted) setPhoneLimits(form.limits)
    }).catch(() => { /* 桁数を取得できない場合も手動検索は使える。 */ })
    return () => controller.abort()
  }, [limits])
  useEffect(() => () => activeRequest.current?.abort(), [])

  const kanaLookup = method === 'nameKana'
  const dogLookup = method === 'dogNameOnly'
  // 連絡先・フリガナ・愛犬の名前は、選んだ照合方法の1つだけを入力する。
  const primary = dogLookup
    ? { label: '愛犬の名前', value: dogName, set: setDogName, maxLength: 60 }
    : kanaLookup
      ? { label: 'お名前のフリガナ', value: nameKana, set: setNameKana, maxLength: 100 }
      : { label: '電話番号またはメールアドレス', value: contact, set: setContact, maxLength: 254 }
  const isMemberMatch = method === 'dogName' || method === 'memberNumber'
  const verificationLabel = method === 'dogName' ? '愛犬の名前' : '会員番号'
  const canSearch = !pending && Boolean(primary.value.trim() && (!isMemberMatch || verification.trim()))
  const resetResults = () => {
    activeRequest.current?.abort()
    activeRequest.current = null
    setResults(null)
    setError('')
    setPending(false)
  }

  const search = async (phone?: string) => {
    if (!canSearch) return
    activeRequest.current?.abort()
    const controller = new AbortController()
    activeRequest.current = controller
    setResults(null)
    setError('')
    setPending(true)
    try {
      const customers = await lookupReceptionCustomer(dogLookup ? { dogName: dogName.trim() } : kanaLookup ? { nameKana: nameKana.trim() } : {
        contact: phone ?? contact.trim(),
        ...(isMemberMatch ? { membership: { by: method, value: verification.trim() } } : {}),
      }, controller.signal)
      if (!controller.signal.aborted) setResults(customers)
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'お客さまを検索できませんでした。もう一度お試しください。')
    } finally {
      if (!controller.signal.aborted) setPending(false)
    }
  }

  const suggest = useEffectEvent((number: string) => {
    // 「検索する」で先に検索済みの入力は再送しない。
    if (!activeRequest.current) void search(number)
  })
  useEffect(() => {
    if (method !== 'contact' || !phoneLimits || !contact.trim()) return
    const phone = phoneForLookup(contact, phoneLimits)
    if (!phone) return
    const timer = window.setTimeout(() => suggest(phone), PHONE_LOOKUP_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [method, contact, phoneLimits])

  return <section className="record-panel" aria-labelledby="returning-customer-title">
    <h2 id="returning-customer-title">お客さまを検索</h2>
    <div className="returning-customer-form" role="search" aria-label="お客さまを検索" onKeyDown={event => {
      if (event.target instanceof HTMLInputElement && event.key === 'Enter' && !event.nativeEvent.isComposing) {
        event.preventDefault()
        if (event.metaKey) void search()
      }
    }}>
      <ChoiceSelect label="照合方法" value={method} options={[...METHODS]} onChange={value => {
        const choice = METHODS.find(option => option.value === value)
        if (!choice || choice.value === method) return
        setMethod(choice.value)
        setVerification('')
        resetResults()
      }} />
      <div className={`returning-customer-fields ${isMemberMatch ? 'is-member' : ''}`}>
        <label>{primary.label}
          <input value={primary.value} maxLength={primary.maxLength} autoComplete="off" aria-describedby="returning-customer-help" onChange={event => {
            primary.set(event.target.value)
            resetResults()
          }} />
        </label>
        {isMemberMatch && <label>{verificationLabel}
          <input value={verification} maxLength={100} autoComplete="off" onChange={event => {
            setVerification(event.target.value)
            resetResults()
          }} />
        </label>}
        <button type="button" className="primary-button" onClick={() => void search()} disabled={!canSearch}>
          {pending ? (isMemberMatch ? '照合中…' : '検索中…') : (isMemberMatch ? '照合する' : '検索する')}
        </button>
      </div>
    </div>
    <p id="returning-customer-help">{isMemberMatch
      ? `登録した連絡先と${verificationLabel}を入力してください。`
      : dogLookup ? '登録した愛犬の名前をすべて入力してください。'
        : kanaLookup ? '登録したお名前のフリガナをすべて入力してください。' : '電話番号を入力すると候補が表示されます。メールアドレスは「検索する」を押してください。'}</p>
    {error && <p role="alert" className="staff-error">{error}</p>}
    <div role="status">
      {pending && (isMemberMatch ? '会員情報を照合しています…' : 'お客さまを検索しています…')}
      {results?.length === 0 && (isMemberMatch
        ? '一致する会員が見つかりません。入力した情報を確認してください。'
        : '一致するお客さまが見つかりません。登録した検索情報を確認してください。')}
      {results && results.length > 0 && (isMemberMatch
        ? `${results.length}件の会員情報が一致しました。お名前を確認して選んでください。`
        : `${results.length}件見つかりました。お名前と愛犬を確認して選んでください。`)}
    </div>
    {results && results.length > 0 && <ul className="reception-admin-pending-list returning-customer-results">
      {results.map(customer => <li key={customer.customerId}>
        <div>
          <strong>{customer.owner.name}</strong>
          {customer.membershipPlan && <span>{customer.membershipPlan}</span>}
          {customer.owner.nameKana && <span>{customer.owner.nameKana}</span>}
          {customer.dogs.length > 0 && <span>愛犬 {customer.dogs.map(dog => dog.name).join('・')}</span>}
          {customer.lastVisitedAt && <span>最終受付 {formatDateTime(customer.lastVisitedAt)}</span>}
        </div>
        <button type="button" className="refresh-button" aria-label={`${customer.owner.name}さまの情報で受付する`} onClick={() => onSelect(customer)}>この情報で受付する</button>
      </li>)}
    </ul>}
  </section>
}
