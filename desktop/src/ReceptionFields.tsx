import { DatePicker } from './DatePicker'
import { ChoiceSelect } from './ChoiceSelect'
import type { ReactNode } from 'react'
import type { CustomFieldDefinition, CustomValues, ReceptionForm, ReceptionOwnerInput } from './api'
import { duplicatesBuiltInField, fieldSetting, OWNER_SEX_OPTIONS } from './receptionForm'

export function CustomFields({ definitions, entity, values = {}, onChange }: {
  definitions?: CustomFieldDefinition[]
  entity: string
  values?: CustomValues
  onChange: (values: CustomValues) => void
}) {
  return <>{definitions?.filter((field) => field.active && field.entityType === entity && !duplicatesBuiltInField(field)).map((field) => {
    const value = values[field.fieldKey]
    const set = (value: CustomValues[string]) => onChange({ ...values, [field.fieldKey]: value })
    return <label className="field" key={field.fieldKey}>
      <span>{field.label} {field.required ? <b>必須</b> : <em>任意</em>}</span>
      {field.fieldType === 'boolean' ? <ChoiceSelect label={field.label} value={typeof value === 'boolean' ? String(value) : ''} onChange={(value) => set(value === '' ? null : value === 'true')}
        options={[{ value: '', label: '未選択' }, { value: 'true', label: 'はい' }, { value: 'false', label: 'いいえ' }]} />
        : field.fieldType === 'select' ? <ChoiceSelect label={field.label} value={String(value ?? '')} onChange={set}
          options={[{ value: '', label: '未選択' }, ...(field.options ?? []).map((option) => ({ value: option, label: option }))]} /> : field.fieldType === 'date' ? <DatePicker label={field.label} value={String(value ?? '')} onChange={set} /> : <input type={field.fieldType} step={field.fieldType === 'number' ? 'any' : undefined} maxLength={4000}
        placeholder={field.placeholder ?? undefined} value={String(value ?? '')}
        onChange={(e) => set(field.fieldType === 'number' ? e.target.value === '' ? null : Number(e.target.value) : e.target.value)} />}
    </label>
  })}</>
}

export function OwnerFields({ form, owner, onChange, addressAssist }: { form: ReceptionForm; owner: ReceptionOwnerInput; addressAssist?: ReactNode; onChange: (owner: ReceptionOwnerInput) => void }) {
  const address = fieldSetting(form, 'customer_address', '住所')
  return <div className="field-grid owner-grid">
    <label className="field"><span>お名前 <b>必須</b></span><input autoComplete="name" value={owner.name} onChange={(e) => onChange({ ...owner, name: e.target.value })} placeholder="山田 花子" /></label>
    {([
      ['nameKana', 'customer_name_kana', 'ふりがな', 'text', true],
      ['phone', 'customer_phone', '電話番号', 'tel', true],
      ['email', 'customer_email', 'メール', 'email', false],
      ['birthDate', 'customer_birth_date', '生年月日', 'date', false],
      ['sex', 'customer_sex', '性別', 'text', false],
    ] as const).map(([key, fieldKey, label, type, required]) => {
      if (!form.receptionFields && (key === 'birthDate' || key === 'sex')) return null
      const setting = fieldSetting(form, fieldKey, label, required)
      return setting.enabled && <label className="field" key={key}><span>{setting.label} {setting.required ? <b>必須</b> : <em>任意</em>}</span>
        {key === 'birthDate' ? <DatePicker label={setting.label} value={owner.birthDate ?? ''} onChange={(value) => onChange({ ...owner, birthDate: value })} />
          : key === 'sex' ? <ChoiceSelect label={setting.label} value={owner.sex ?? ''} onChange={(value) => onChange({ ...owner, sex: value })}
            // 選択式になる前に登録された表記は、選び直すまでそのまま残す。
            options={[{ value: '', label: '未選択' }, ...[...new Set([...OWNER_SEX_OPTIONS, ...(owner.sex ? [owner.sex] : [])])].map((option) => ({ value: option, label: option }))]} />
          : <input type={type} value={owner[key] ?? ''} onChange={(e) => onChange({ ...owner, [key]: e.target.value })} />}
      </label>
    })}
    {address.enabled && <>
      <p className="address-guidance">{address.label}（{address.required ? '必須' : '任意'}）: 入力する場合は郵便番号・都道府県・市区町村・番地を入力してください。</p>
      {([
        ['postalCode', '郵便番号', 'postal-code', 8], ['state', '都道府県', 'address-level1', 100],
        ['city', '市区町村', 'address-level2', 100], ['address1', '番地', 'address-line1', 255], ['address2', '建物名・部屋番号', 'address-line2', 255],
      ] as const).map(([key, label, autoComplete, maxLength]) => <label className="field" key={key}>
        <span>{label}{key === 'address2' && <em>任意</em>}</span>
        <input value={owner.address?.[key] ?? ''} autoComplete={autoComplete} maxLength={maxLength} inputMode={key === 'postalCode' ? 'numeric' : undefined}
          onChange={(e) => onChange({ ...owner, address: { postalCode: '', state: '', city: '', address1: '', ...owner.address, [key]: key === 'postalCode' ? e.target.value.normalize('NFKC') : e.target.value } })} />
      </label>)}
      {addressAssist}
    </>}
    <CustomFields definitions={form.customFieldDefinitions} entity="consumer" values={owner.customFields} onChange={(customFields) => onChange({ ...owner, customFields })} />
  </div>
}
