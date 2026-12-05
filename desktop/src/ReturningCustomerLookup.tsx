import { useEffect, useRef, useState } from 'react'
import { lookupReceptionCustomer, type MembershipMatch, type ReturningCustomer } from './api'
import { ChoiceSelect } from './ChoiceSelect'
import { formatDateTime } from './format'

const METHODS = [
  { value: 'contact', label: '連絡先のみ' },
  { value: 'nameKana', label: 'フリガナのみ' },
  { value: 'dogNameOnly', label: '愛犬の名前のみ' },
  { value: 'dogName', label: '愛犬の名前で会員照合' },
  { value: 'memberNumber', label: '会員番号で会員照合' },
] as const

export default function ReturningCustomerLookup({ onSelect, initialContact = '', initialNameKana = '' }: {
  onSelect: (customer: ReturningCustomer) => void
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
  const activeRequest = useRef<AbortController | null>(null)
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
    setResults(null)
    setError('')
    setPending(false)
  }

  const search = async () => {
    if (!canSearch) return
    activeRequest.current?.abort()
    const controller = new AbortController()
    activeRequest.current = controller
    setResults(null)
    setError('')
    setPending(true)
    try {
      const customers = await lookupReceptionCustomer(dogLookup ? { dogName: dogName.trim() } : kanaLookup ? { nameKana: nameKana.trim() } : {
        contact: contact.trim(),
        ...(isMemberMatch ? { membership: { by: method, value: verification.trim() } } : {}),
      }, controller.signal)
      if (!controller.signal.aborted) setResults(customers)
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'お客さまを検索できませんでした。もう一度お試しください。')
    } finally {
      if (!controller.signal.aborted) setPending(false)
    }
  }

  return <section className="record-panel" aria-labelledby="returning-customer-title">
    <h2 id="returning-customer-title">再来店のお客さま</h2>
    <div className="returning-customer-form" role="search" aria-label="再来店のお客さまを検索" onKeyDown={event => {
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
        : kanaLookup ? '登録したお名前のフリガナをすべて入力してください。' : '登録した連絡先をすべて入力してください。'}</p>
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
