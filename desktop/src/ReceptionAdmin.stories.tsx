import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, userEvent } from 'storybook/test'
import { scan as sampleCombination } from '../../tests/fixtures/combination-certificate.json'
import ReceptionAdmin from './ReceptionAdmin'
import Reception from './Reception'
import { selectStore } from './auth/session'
import { demoForm, demoMember, demoMemberNumber, demoStore } from './reception-story-data'
import styles from './styles.css?inline'

const sampleExpiry = '2025-11-28'
const sampleRabies = {
  issuedOn: '2026-11-10', expiresOn: '2027-11-10', expiryAbsent: false, vaccineType: 'rabies',
  details: {
    ownerName: '架空 花子', ownerNameKana: 'カクウ ハナコ', ownerBirthDate: '1986-07-14', ownerPhone: '090-0000-1234',
    ownerAddress: { postalCode: '150-0041', state: '東京都', city: '渋谷区', address1: '神南1-2-3' },
    dogName: 'モカ', dogBirthDate: '2021-03-16', dogBreed: '柴', dogSex: 'female',
  },
}

const meta = {
  title: 'ドッグラン受付/スタッフ受付',
  id: 'reception-staff',
  component: ReceptionAdmin,
  parameters: { layout: 'fullscreen' },
  decorators: [Story => <>
    <style>{styles}</style>
    <div className="app-shell admin-shell"><main className="app-main"><Story /></main></div>
  </>],
  beforeEach: ({ id }) => {
    const fetch = window.fetch
    selectStore(demoStore)
    const scanFirst = /--(rabies-certificate-first|two-dog-certificates-first|printed-certificate-expiry)$/.test(id)
    const pending = {
      code: '482913',
      status: 'pending',
      owner: { ...demoMember.owner, nameKana: '' },
      dogs: demoMember.dogs,
      dogCount: 1,
      totalAmount: 1600,
      confirmedRules: demoForm.rules.map(rule => rule.id),
      returningVisit: true,
    }
    const twoDogs = [...demoMember.dogs, { ...demoMember.dogs[0], dogId: 2, name: 'ラテ' }]
    const twoDogDraft = {
      ...pending,
      code: '642810',
      returningVisit: false,
      owner: demoMember.owner,
      dogs: twoDogs,
      dogCount: 2,
      totalAmount: 2600,
      reception: {
        owner: demoMember.owner,
        dogs: twoDogs,
        confirmedRules: pending.confirmedRules,
        newCredentials: [{ dogIndex: 1, kind: 'vaccination', label: 'ワクチン接種証明書', issuedOn: '2026-11-29', expiresOn: '2027-11-29', verified: true }],
      },
    }
    window.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href)
      if (url.pathname.endsWith('/customer-names')) {
        const request = JSON.parse(String(init?.body))
        return Response.json(request.contact === demoMember.owner.phone ? [
          { customerId: demoMember.customerId, name: demoMember.owner.name },
          { customerId: 'cus_household_story', name: '山田 太郎' },
        ] : [])
      }
      if (url.pathname.endsWith('/customer-lookup')) {
        const request = JSON.parse(String(init?.body))
        if (request.nameKana) return Response.json(request.nameKana === demoMember.owner.nameKana ? [demoMember] : [])
        if (request.contact !== demoMember.owner.phone) return Response.json([])
        if (request.membership) {
          const expected = request.membership.by === 'dogName' ? demoMember.dogs[0].name : demoMemberNumber
          return Response.json(request.membership.value === expected ? [{ ...demoMember, membershipPlan: 'ドッグラン年間会員' }] : [])
        }
        return Response.json([demoMember, {
          ...demoMember,
          customerId: 'cus_household_story',
          owner: { ...demoMember.owner, name: '山田 太郎', nameKana: 'ヤマダ タロウ' },
          dogs: [{ ...demoMember.dogs[0], dogId: 2, name: 'ラテ' }],
        }])
      }
      if (url.pathname.endsWith('/reception-form')) return Response.json(scanFirst || /--(manual-expiry|reduce-to-one-dog|certificate-scan-needs-review|expired-certificate)$/.test(id)
        ? { ...demoForm, receptionFields: [
          ...demoForm.receptionFields,
          { fieldKey: 'credential', label: '接種証明書', enabled: true, required: true },
          ...(scanFirst ? [
            { fieldKey: 'customer_birth_date', label: '生年月日', enabled: true, required: true },
            { fieldKey: 'subject_birth_date', label: '愛犬の誕生日', enabled: true, required: true },
            { fieldKey: 'customer_address', label: '住所', enabled: true, required: false },
          ] : []),
        ] }
        : demoForm)
      if (url.pathname.endsWith('/healthz')) return Response.json({ status: 'ok' })
      if (url.pathname.endsWith('/reception-membership/customers/' + demoMember.customerId)) {
        return Response.json({ activePlan: null, subjects: [{ id: 'dog_story', subjectType: 'dog', name: 'モカ', archived: false }], credentials: [] })
      }
      if (url.pathname.endsWith('/pre-receptions')) return Response.json({ preReceptions: [pending] })
      if (url.pathname.endsWith('/pre-receptions/482913')) return Response.json(pending)
      if (url.pathname.endsWith('/pre-receptions/642810')) return Response.json(twoDogDraft)
      if (url.pathname.endsWith('/reception-credentials/extract') && id.endsWith('--printed-certificate-expiry')) {
        return Response.json(sampleCombination)
      }
      if (url.pathname.endsWith('/reception-credentials/extract')) return Response.json(scanFirst ? sampleRabies : id.endsWith('--expired-certificate') ? {
        issuedOn: '2024-11-28', expiresOn: sampleExpiry, expiryAbsent: false,
      } : {
        issuedOn: '2024-11-28',
        expiresOn: null,
        expiryAbsent: false,
        issue: {
          code: 'expiryUnreadable',
          reasonJa: '画像の下部が切れており、有効期限欄を確認できない。',
          reasonEn: 'The bottom of the image is cropped, so the expiry field cannot be verified.',
        },
      })
      if (url.pathname.endsWith('/pre-receptions/642810/confirm')) {
        const { reception } = JSON.parse(String(init?.body))
        return Response.json({
          status: 'accepted', receptionNumber: 'RCP-0042', dogCount: reception.dogs.length,
          totalAmount: demoForm.courses.find(course => course.dogCount === reception.dogs.length)?.amount,
        }, { status: 201 })
      }
      return Response.json({ receptions: [], hasMore: false })
    }
    return () => { window.fetch = fetch; selectStore(null) }
  },
} satisfies Meta<typeof ReceptionAdmin>
export default meta
type Story = StoryObj<typeof meta>

export const ReturningGuest: Story = {
  name: '電話番号の入力で再来店の候補を表示',
  play: async ({ canvas, userEvent }) => {
    await userEvent.type(canvas.getByLabelText('電話番号'), demoMember.owner.phone)
    await expect(await canvas.findByRole('button', { name: '山田 花子' })).toBeVisible()
  },
}

export const MemberByDog: Story = {
  name: '愛犬の名前で会員照合',
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole('button', { name: 'ほかの方法で検索' }))
    await userEvent.click(canvas.getByRole('radio', { name: '愛犬の名前で会員照合' }))
    await userEvent.type(canvas.getByLabelText('電話番号またはメールアドレス'), demoMember.owner.phone)
    await userEvent.type(canvas.getByLabelText('愛犬の名前', { exact: true }), demoMember.dogs[0].name)
    await userEvent.click(canvas.getByRole('button', { name: '照合する' }))
    await expect(await canvas.findByText('ドッグラン年間会員')).toBeVisible()
  },
}

export const ReturningGuestByKana: Story = {
  name: 'お名前のフリガナで再来店を検索',
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole('button', { name: 'ほかの方法で検索' }))
    await userEvent.click(canvas.getByRole('radio', { name: 'フリガナのみ' }))
    await userEvent.type(canvas.getByLabelText('お名前のフリガナ'), demoMember.owner.nameKana)
    await userEvent.click(canvas.getByRole('button', { name: '検索する' }))
    await expect(await canvas.findByRole('button', { name: '山田 花子さまの情報で受付する' })).toBeVisible()
  },
}

export const MemberByNumber: Story = {
  name: '会員番号で会員照合',
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole('button', { name: 'ほかの方法で検索' }))
    await userEvent.click(canvas.getByRole('radio', { name: '会員番号で会員照合' }))
    await userEvent.type(canvas.getByLabelText('電話番号またはメールアドレス'), demoMember.owner.phone)
    await userEvent.type(canvas.getByLabelText('会員番号', { exact: true }), demoMemberNumber)
    await userEvent.click(canvas.getByRole('button', { name: '照合する' }))
    await expect(await canvas.findByText('ドッグラン年間会員')).toBeVisible()
    await expect(canvas.queryByRole('link', { name: 'Fieldの受付台帳を開く' })).not.toBeInTheDocument()
  },
}

export const PublicHandoff: Story = {
  name: '公開受付の再来店コードを確認',
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole('button', { name: '受付内容を確認' }))
    const contact = await canvas.findByLabelText('電話番号またはメールアドレス')
    await expect(contact).toHaveValue(demoMember.owner.phone)
    await userEvent.click(canvas.getByRole('button', { name: '検索する' }))
    await userEvent.click(await canvas.findByRole('button', { name: '山田 花子さまの情報で受付する' }))
    await expect(canvas.getByLabelText(/ふりがな/)).toHaveValue(demoMember.owner.nameKana)
  },
}

export const ReduceToOneDog: Story = {
  name: '証明書がある1頭を選び直す',
  render: () => <div className="reception-admin"><Reception staff initialCode="642810" /></div>,
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole('button', { name: '1頭に変更する' }))
    await expect(canvas.getByRole('group', { name: '受付する1頭を選んでください' })).toBeVisible()
  },
}

export const KioskEnglish: Story = {
  name: '店頭セルフ受付（English）',
  render: () => <Reception />,
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole('button', { name: 'English' }))
    await expect(await canvas.findByRole('heading', { name: 'Choose an admission pass' })).toBeVisible()
  },
}

export const ManualExpiry: Story = {
  name: '証明書の期限日の手入力と既存会員の確認',
  render: () => <div className="reception-admin"><Reception staff initialCode="642810" /></div>,
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole('button', { name: '手入力する' }))
    const expiry = canvas.getByLabelText('証明書 1 の有効期限')
    await userEvent.clear(expiry)
    await userEvent.type(expiry, '2028-09-17')
    await expect(expiry).toHaveValue('2028-09-17')
    await expect(await canvas.findByRole('radio', { name: '山田 花子' })).not.toBeChecked()
    expiry.scrollIntoView({ block: 'center' })
  },
}

export const CertificateScanNeedsReview: Story = {
  name: 'AIで証明書を確認できなかった理由',
  render: () => <div className="reception-admin"><Reception staff initialCode="642810" /></div>,
  play: async ({ canvas }) => {
    await uploadSampleCertificate(await canvas.findByLabelText('証明書 1 の写真'), 'cropped')
    const issue = await canvas.findByRole('alert')
    await expect(issue).toHaveTextContent('画像の下部が切れており、有効期限欄を確認できない。')
    issue.scrollIntoView({ block: 'center' })
  },
}

export const ExpiredCertificate: Story = {
  name: '期限切れの証明書を読み取った結果',
  render: CertificateScanNeedsReview.render,
  play: async ({ canvas }) => {
    await uploadSampleCertificate(await canvas.findByLabelText('証明書 1 の写真'), 'expired')
    const issue = await canvas.findByRole('alert')
    await expect(issue).toHaveTextContent('有効期限は 2025/11/28 です。')
    issue.scrollIntoView({ block: 'center' })
  },
}

export const RabiesCertificateFirst: Story = {
  name: '狂犬病の証明書を先に読み取る',
  render: () => <Reception />,
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByText('愛犬 1頭', { exact: true }))
    await userEvent.click(canvas.getByRole('button', { name: /次へ進む/ }))
    await userEvent.click(canvas.getByRole('button', { name: '接種証明書を先に読み取る' }))
    await uploadSampleCertificate(canvas.getByLabelText('接種証明書の写真'), 'rabies')
    await expect(await canvas.findByText('狂犬病予防接種証明書')).toBeVisible()
    await expect(canvas.getByText(sampleRabies.details.ownerBirthDate)).toBeVisible()
    await expect(canvas.getByText(sampleRabies.details.dogBirthDate)).toBeVisible()
    await expect(canvas.getByLabelText(/お名前 必須/)).toHaveValue(sampleRabies.details.ownerName)
  },
}

export const TwoDogCertificatesFirst: Story = {
  name: '2頭分の証明書を先に読み取る',
  render: () => <Reception />,
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByText('愛犬 2頭', { exact: true }))
    await userEvent.click(canvas.getByRole('button', { name: /次へ進む/ }))
    await userEvent.click(canvas.getByRole('button', { name: '接種証明書を先に読み取る' }))
    await uploadSampleCertificate(canvas.getByLabelText('1頭目の接種証明書の写真'), 'rabies')
    await expect(await canvas.findByRole('button', { name: '証明書 1 の有効期限' })).toBeVisible()
    await uploadSampleCertificate(canvas.getByLabelText('2頭目の接種証明書の写真'), 'rabies')
    await expect(await canvas.findByRole('button', { name: '証明書 2 の有効期限' })).toBeVisible()
    await expect(canvas.getByLabelText('番地')).toHaveValue('神南1-2-3')
  },
}

export const PrintedCertificateExpiry: Story = {
  name: '混合ワクチンの証明書から有効期限と飼い主の住所を自動入力',
  render: () => <Reception />,
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByText('愛犬 1頭', { exact: true }))
    await userEvent.click(canvas.getByRole('button', { name: /次へ進む/ }))
    await userEvent.click(canvas.getByRole('button', { name: '接種証明書を先に読み取る' }))
    await uploadSampleCertificate(canvas.getByLabelText('接種証明書の写真'), 'combination')
    await expect(await canvas.findByRole('button', { name: '証明書 1 の有効期限' })).toHaveTextContent('2028/09/17')
    await expect(canvas.getByLabelText(/お名前 必須/)).toHaveValue(sampleCombination.details.ownerName)
    await expect(canvas.getByLabelText('番地')).toHaveValue('神南1-2-3')
    canvas.getByRole('button', { name: '証明書 1 の有効期限' }).scrollIntoView({ block: 'center' })
  },
}

async function uploadSampleCertificate(input: HTMLElement, scenario: 'cropped' | 'expired' | 'rabies' | 'combination') {
  const photo = document.createElement('canvas')
  photo.width = 480
  photo.height = scenario === 'rabies' || scenario === 'combination' ? 340 : scenario === 'cropped' ? 144 : 216
  const image = photo.getContext('2d')
  if (!image) throw new Error('Could not render the sample certificate')
  image.fillStyle = '#f7f5ed'
  image.fillRect(0, 0, photo.width, photo.height)
  image.fillStyle = '#293748'
  image.font = 'bold 24px sans-serif'
  image.fillText(scenario === 'rabies' ? '狂犬病予防接種証明書' : 'ワクチン接種証明書', 24, 47)
  image.font = '16px sans-serif'
  image.fillText('見本', 24, 78)
  if (scenario === 'rabies' || scenario === 'combination') {
    const { details, issuedOn, expiresOn } = scenario === 'rabies' ? sampleRabies : sampleCombination
    image.fillText(`飼い主 ${details.ownerName}　生年月日 ${details.ownerBirthDate}`, 24, 124)
    image.fillText(`犬名 ${details.dogName}　犬の生年月日 ${details.dogBirthDate}`, 24, 163)
    image.fillText(`接種日 ${issuedOn}`, 24, 202)
    image.fillText('有効期限 ' + expiresOn, 24, 241)
    image.fillText('飼い主住所　東京都渋谷区神南1-2-3　〒150-0041', 24, 280)
    image.fillText(details.ownerNameKana + '　電話 ' + details.ownerPhone, 24, 319)
  } else {
    image.fillText('接種日  2024/11/28', 24, 124)
    image.fillText(`有効期限  ${sampleExpiry.replaceAll('-', '/')}`, 24, 172)
  }
  const blob = await new Promise<Blob | null>(resolve => photo.toBlob(resolve, 'image/jpeg'))
  if (!blob) throw new Error('Could not encode the sample certificate')
  await userEvent.upload(input, new File([blob], 'certificate.jpg', { type: 'image/jpeg' }))
}
