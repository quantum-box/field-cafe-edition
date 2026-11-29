import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect } from 'storybook/test'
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

export const Entry: Story = { name: '初回・再来店の入口' }

export const ReturningGuest: Story = {
  name: '再来店のお客さま情報',
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole('radio', { name: '以前利用したことがある' }))
    await userEvent.click(canvas.getByText('愛犬 1頭', { exact: true }))
    await userEvent.click(canvas.getByRole('button', { name: /次へ進む/ }))
    await expect(canvas.getByText(/前回登録した電話番号/)).toBeVisible()
  },
}

export const English: Story = {
  name: '公開受付（English）',
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole('button', { name: 'English' }))
    await expect(canvas.getByRole('heading', { name: 'Choose an admission pass' })).toBeVisible()
  },
}
