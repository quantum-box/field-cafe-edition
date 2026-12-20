import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect } from 'storybook/test'
import { readCertificateDetails } from '../../web/apps/public-order/src/reception/certificate-details'
import { ReceptionFlow } from '../../web/apps/public-order/src/reception/ReceptionFlow'
import { LEGACY_BOXES } from '../../web/apps/public-order/src/reception/contract'
import { forgetPreReception } from '../../web/apps/public-order/src/reception/storage'
import styles from '../../web/apps/public-order/src/styles.css?inline'
import { demoForm, demoStore } from './reception-story-data'

const meta = {
  title: 'ドッグラン受付/公開受付',
  id: 'reception-public',
  component: ReceptionFlow,
  parameters: { layout: 'fullscreen' },
  decorators: [Story => <><style>{styles}</style><Story /></>],
  beforeEach: () => {
    forgetPreReception(demoStore.id)
    localStorage.removeItem('field-cafe.public-reception-language')
  },
  args: {
    tenantId: demoStore.id,
    form: { ...demoForm, storeName: demoStore.name, boxes: LEGACY_BOXES },
    onSubmitReception: async (input) => ({
      code: '482913',
      storeName: demoStore.name,
      ownerName: input.owner.name,
      dogCount: input.dogs.length,
      totalAmount: demoForm.courses.find(course => course.dogCount === input.dogs.length)?.amount ?? 0,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      returningVisit: input.returningVisit,
    }),
  },
} satisfies Meta<typeof ReceptionFlow>
export default meta
type Story = StoryObj<typeof meta>

export const Entry: Story = { name: '受付の入口' }

export const CertificateFirst: Story = {
  name: '混合ワクチンの接種証明書を先に読み取る',
  args: {
    form: {
      ...demoForm,
      storeName: demoStore.name,
      boxes: {
        ...LEGACY_BOXES,
        ownerBirthDate: { ...LEGACY_BOXES.ownerBirthDate, shown: true },
        dogBirthDate: { ...LEGACY_BOXES.dogBirthDate, shown: true },
      },
    },
    onScanCertificate: async () => readCertificateDetails([
      '犬 の 混合 ワク チン 接種 証 明 書',
      '飼い 主 氏 名 架空 花子',
      '飼い 主 の 生年 月 日 1986 年 7 月 14 日',
      '犬 名 モカ',
      '犬 の 生年 月 日 2021 年 3 月 16 日',
      '犬 種 柴 犬　性 別 メス',
    ].join('\n')),
  },
  play: async ({ canvas, canvasElement, userEvent }) => {
    await userEvent.click(canvas.getByText('愛犬 1頭', { exact: true }))
    await userEvent.click(canvas.getByRole('button', { name: '次へ進む' }))
    await expect(canvas.getByRole('listitem', { current: 'step' })).toHaveTextContent('お客さま')
    const certificate = canvas.getByRole('region', { name: '混合ワクチンの接種証明書から入力する' })
    const ownerName = canvas.getByRole('textbox', { name: /^お名前/ })
    const card = ownerName.closest('form')
    if (!card) throw new Error('Missing reception form')
    await expect(Number.parseFloat(getComputedStyle(card).paddingInlineStart)).toBeGreaterThanOrEqual(16)
    await expect(certificate).toBeVisible()
    await expect(certificate.compareDocumentPosition(ownerName) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const input = canvasElement.querySelector<HTMLInputElement>('input[type=file]')
    if (!input) throw new Error('Missing certificate file input')
    await expect(ownerName).toHaveValue('')
    await userEvent.upload(input, new File(['sample'], 'combination-vaccine-certificate.jpg', { type: 'image/jpeg' }))
    await expect(await canvas.findByText(/読み取った項目を自動入力しました/)).toBeVisible()
    await expect(ownerName).toHaveValue('架空 花子')
    await expect(canvas.getByLabelText('生年月日', { exact: true })).toHaveValue('1986-07-14')
    await expect(canvas.getByText('1986-07-14')).toBeVisible()
    await expect(canvas.getByText('2021-03-16')).toBeVisible()
    await expect(certificate).toHaveTextContent('柴犬')
    await expect(certificate).toHaveTextContent('メス')
  },
}

export const CertificateDogDetails: Story = {
  name: '愛犬について（証明書から自動入力）',
  args: CertificateFirst.args,
  play: async (context) => {
    await CertificateFirst.play?.(context)
    const { canvas, userEvent } = context
    await userEvent.type(canvas.getByRole('textbox', { name: /^電話番号/ }), '090-1234-5678')
    await userEvent.click(canvas.getByRole('button', { name: '次へ進む' }))
    await expect(canvas.getByRole('heading', { name: '愛犬について' })).toBeVisible()
    await expect(canvas.getByRole('textbox', { name: /^犬種/ })).toHaveValue('柴犬')
    await expect(canvas.getByRole('radio', { name: 'メス' })).toBeChecked()
  },
}

export const ReturningGuest: Story = {
  name: '再来店のお客さま情報',
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByText('愛犬 1頭', { exact: true }))
    await userEvent.click(canvas.getByRole('button', { name: /次へ進む/ }))
    await userEvent.click(canvas.getByRole('button', { name: '登録情報を店頭で確認してもらう' }))
    await expect(canvas.getByText(/前回登録した情報を1つ/)).toBeVisible()
    await userEvent.click(canvas.getByRole('radio', { name: 'メールアドレス' }))
    await expect(canvas.getByRole('textbox', { name: 'メールアドレス' })).toBeVisible()
    await userEvent.click(canvas.getByRole('radio', { name: 'お名前のフリガナ' }))
    const kana = canvas.getByRole('textbox', { name: 'お名前のフリガナ' })
    await userEvent.type(kana, 'ヤマダ ハナコ')
    await expect(kana).toHaveValue('ヤマダ ハナコ')
    await expect(canvas.getAllByRole('textbox')).toHaveLength(1)
  },
}

export const English: Story = {
  name: '公開受付（English）',
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole('button', { name: 'English' }))
    await expect(canvas.getByRole('heading', { name: 'Choose an admission pass' })).toBeVisible()
  },
}

export const GuestFromAbroad: Story = {
  name: '海外のお客さま（住所・電話番号）',
  args: {
    form: { ...demoForm, storeName: demoStore.name, boxes: { ...LEGACY_BOXES, address: { shown: true, required: true, label: '住所' } } },
  },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole('button', { name: 'English' }))
    await userEvent.click(canvas.getByText('1 dog', { exact: true }))
    await userEvent.click(canvas.getByRole('button', { name: 'Continue' }))
    await expect(canvas.getByRole('textbox', { name: /^Phone number/ })).toHaveAttribute('placeholder', '090-1234-5678 or +1 415 555 0100')
    const addressBoxes = () => canvas.getAllByRole('textbox').slice(-5).map(box => box.closest('label')?.querySelector('span')?.textContent?.trim())
    await expect(addressBoxes()).toEqual(['Postal code', 'Prefecture', 'City or ward', 'Street address', 'Building and room number'])
    const country = canvas.getByRole('combobox', { name: 'Country or region' })
    await userEvent.selectOptions(country, 'US')
    await expect(addressBoxes()).toEqual(['Street address', 'Apartment, suite or building', 'City or town', 'State', 'Postal / ZIP code'])
    await userEvent.selectOptions(country, 'HK')
    await expect(canvas.queryByRole('textbox', { name: /^Postal/ })).toBeNull()
  },
}
