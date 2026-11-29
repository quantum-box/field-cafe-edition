import { receptionFieldLabel, receptionTranslator, type ReceptionLocale } from '../../shared/reception-language'
import { DatePicker } from './DatePicker'
import { ChoiceSelect } from './ChoiceSelect'
import type { ReactNode } from 'react'
import type { CustomFieldDefinition, CustomValues, ReceptionForm, ReceptionOwnerInput } from './api'
import { duplicatesBuiltInField, fieldSetting, OWNER_SEX_OPTIONS } from './receptionForm'

export function CustomFields({ definitions, entity, values = {}, onChange, locale = 'ja' }: {
  definitions?: CustomFieldDefinition[]
  entity: string
  locale?: ReceptionLocale
  values?: CustomValues
  onChange: (values: CustomValues) => void
}) {
  const t = receptionTranslator(locale)
  return <>{definitions?.filter((field) => field.active && field.entityType === entity && !duplicatesBuiltInField(field)).map((field) => {
    const value = values[field.fieldKey]
    const set = (value: CustomValues[string]) => onChange({ ...values, [field.fieldKey]: value })
    return <label className="field" key={field.fieldKey}>
      <span>{field.label} {field.required && <b>{t('必須', 'Required')}</b>}</span>
      {field.fieldType === 'boolean' ? <ChoiceSelect label={field.label} value={typeof value === 'boolean' ? String(value) : ''} onChange={(value) => set(value === '' ? null : value === 'true')}
        options={[{ value: '', label: t('未選択', 'Select') }, { value: 'true', label: t('はい', 'Yes') }, { value: 'false', label: t('いいえ', 'No') }]} />
        : field.fieldType === 'select' ? <ChoiceSelect label={field.label} value={String(value ?? '')} onChange={set}
          options={[{ value: '', label: t('未選択', 'Select') }, ...(field.options ?? []).map((option) => ({ value: option, label: option }))]} /> : field.fieldType === 'date' ? <DatePicker locale={locale} label={field.label} value={String(value ?? '')} onChange={set} /> : <input type={field.fieldType} step={field.fieldType === 'number' ? 'any' : undefined} maxLength={4000}
        placeholder={field.placeholder ?? undefined} value={String(value ?? '')}
        onChange={(e) => set(field.fieldType === 'number' ? e.target.value === '' ? null : Number(e.target.value) : e.target.value)} />}
    </label>
  })}</>
}

export function OwnerFields({ form, owner, onChange, addressAssist, locale = 'ja' }: { form: ReceptionForm; owner: ReceptionOwnerInput; addressAssist?: ReactNode; locale?: ReceptionLocale; onChange: (owner: ReceptionOwnerInput) => void }) {
  const t = receptionTranslator(locale)
  const address = fieldSetting(form, 'customer_address', '住所')
  return <div className="field-grid owner-grid">
    <label className="field"><span>{t('お名前', 'Name')} <b>{t('必須', 'Required')}</b></span><input autoComplete="name" value={owner.name} onChange={(e) => onChange({ ...owner, name: e.target.value })} placeholder={t('山田 花子', 'Jane Smith')} /></label>
    {([
      ['nameKana', 'customer_name_kana', 'ふりがな', 'text', true],
      ['phone', 'customer_phone', '電話番号', 'tel', true],
      ['email', 'customer_email', 'メール', 'email', false],
      ['birthDate', 'customer_birth_date', '生年月日', 'date', false],
      ['sex', 'customer_sex', '性別', 'text', false],
    ] as const).map(([key, fieldKey, label, type, required]) => {
      if (!form.receptionFields && (key === 'birthDate' || key === 'sex')) return null
      const setting = fieldSetting(form, fieldKey, label, required)
      return setting.enabled && <label className="field" key={key}><span>{receptionFieldLabel(setting.label, locale)} {setting.required && <b>{t('必須', 'Required')}</b>}</span>
        {key === 'birthDate' ? <DatePicker locale={locale} label={receptionFieldLabel(setting.label, locale)} value={owner.birthDate ?? ''} onChange={(value) => onChange({ ...owner, birthDate: value })} />
          : key === 'sex' ? <ChoiceSelect label={receptionFieldLabel(setting.label, locale)} value={owner.sex ?? ''} onChange={(value) => onChange({ ...owner, sex: value })}
            // 選択式になる前に登録された表記は、選び直すまでそのまま残す。
            options={[{ value: '', label: t('未選択', 'Select') }, ...[...new Set([...OWNER_SEX_OPTIONS, ...(owner.sex ? [owner.sex] : [])])].map((option) => ({ value: option, label: receptionFieldLabel(option, locale) }))]} />
          : <input type={type} value={owner[key] ?? ''} onChange={(e) => onChange({ ...owner, [key]: e.target.value })} />}
      </label>
    })}
    {address.enabled && <>
      <p className="address-guidance">{t(`${address.label}${address.required ? '（必須）: ' : ': 入力する場合は'}郵便番号・都道府県・市区町村・番地を入力してください。`, address.required ? 'Enter your postal code, prefecture, city and street address.' : 'If you enter an address, include the postal code, prefecture, city and street address.')}</p>
      {([
        ['postalCode', t('郵便番号', 'Postal code'), 'postal-code', 8], ['state', t('都道府県', 'Prefecture'), 'address-level1', 100],
        ['city', t('市区町村', 'City or ward'), 'address-level2', 100], ['address1', t('番地', 'Street address'), 'address-line1', 255], ['address2', t('建物名・部屋番号', 'Building and room number'), 'address-line2', 255],
      ] as const).map(([key, label, autoComplete, maxLength]) => <label className="field" key={key}>
        <span>{label}</span>
        <input value={owner.address?.[key] ?? ''} autoComplete={autoComplete} maxLength={maxLength} inputMode={key === 'postalCode' ? 'numeric' : undefined}
          onChange={(e) => onChange({ ...owner, address: { postalCode: '', state: '', city: '', address1: '', ...owner.address, [key]: key === 'postalCode' ? e.target.value.normalize('NFKC') : e.target.value } })} />
      </label>)}
      {addressAssist}
    </>}
    <CustomFields locale={locale} definitions={form.customFieldDefinitions} entity="consumer" values={owner.customFields} onChange={(customFields) => onChange({ ...owner, customFields })} />
  </div>
}
