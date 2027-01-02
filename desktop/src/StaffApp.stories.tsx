import type { Meta, StoryObj } from '@storybook/react-vite'
import liveMenu from '../../docs/src/userguide/mobile/images/swiftui/live-menu.png'
import storeSearch from '../../docs/src/userguide/mobile/images/swiftui/store-search.png'
import recommendations from '../../docs/src/userguide/mobile/images/swiftui/recommendations.png'
import tableOrders from '../../docs/src/userguide/mobile/images/swiftui/table-orders.png'
import servingPicker from '../../docs/src/userguide/mobile/images/swiftui/serving-picker.png'
import servingSettings from '../../docs/src/userguide/mobile/images/swiftui/serving-settings.png'
import servingStarter from '../../docs/src/userguide/mobile/images/swiftui/serving-checklist.png'
import servingBread from '../../docs/src/userguide/mobile/images/swiftui/serving-bread.png'
import servingTable from '../../docs/src/userguide/mobile/images/swiftui/serving-table.png'
import history from '../../docs/src/userguide/mobile/images/swiftui/order-history.png'
import availability from '../../docs/src/userguide/mobile/images/swiftui/menu-availability.png'
import menuServing from '../../docs/src/userguide/mobile/images/swiftui/menu-serving.png'
import copyChoices from '../../docs/src/userguide/mobile/images/swiftui/menu-copy.png'
import salePeriod from '../../docs/src/userguide/mobile/images/swiftui/sale-period.png'
import agentReply from '../../docs/src/userguide/mobile/images/swiftui/agent-reply.png'

// The views run on iOS. Share the actual XCUITest captures with the staff guide.
type Capture = { image: string; caption: string }

function StaffScreens({ device, screens }: { device: 'iPhone' | 'iPad'; screens: Capture[] }) {
  return (
    <main lang="ja" style={{ fontFamily: 'system-ui, sans-serif', color: '#1d1d1f', padding: 24 }}>
      <header style={{ textAlign: 'center', marginBottom: 20, color: '#55565b', fontSize: 14 }}>
        Field Cafe Staff · SwiftUI · {device} シミュレータでの表示
      </header>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 24, justifyContent: 'center' }}>
        {screens.map(({ image, caption }) => (
          <figure key={image} style={{ margin: 0, width: device === 'iPad' ? 620 : 320, maxWidth: '100%' }}>
            <figcaption style={{ marginBottom: 12, fontSize: 16, fontWeight: 600, textAlign: 'center' }}>
              {caption}
            </figcaption>
            <a href={image} target="_blank" rel="noreferrer" aria-label={'「' + caption + '」を原寸で表示'}>
              <img src={image} alt={caption} style={{ width: '100%', borderRadius: 16, boxShadow: '0 2px 12px #14172318' }} />
            </a>
          </figure>
        ))}
      </div>
    </main>
  )
}

const meta = {
  title: 'スタッフアプリ/SwiftUI',
  id: 'staff-ios',
  component: StaffScreens,
  parameters: { layout: 'fullscreen', controls: { disable: true } },
} satisfies Meta<typeof StaffScreens>
export default meta
type Story = StoryObj<typeof meta>

export const LiveMenu: Story = {
  name: '音声でメニュー候補を表示',
  args: { device: 'iPhone', screens: [
    { image: liveMenu, caption: 'マイクの音量と聞き取った言葉を確認し、候補を選ぶ' },
  ] },
}

export const Ordering: Story = {
  name: 'お店の検索とおすすめ',
  args: { device: 'iPhone', screens: [
    { image: storeSearch, caption: '店名でお店を探す' },
    { image: recommendations, caption: '最初の一品を選ぶ' },
  ] },
}

export const Serving: Story = {
  name: 'セットの提供チェック',
  args: { device: 'iPhone', screens: [
    { image: servingStarter, caption: '前菜を出したら 1/3' },
    { image: servingBread, caption: 'パンも出したら 2/3' },
  ] },
}

export const ServingSettings: Story = {
  name: '提供チェックの設定',
  args: { device: 'iPhone', screens: [
    { image: servingPicker, caption: 'ボロネーゼを探す' },
    { image: servingSettings, caption: 'いつも付く前菜とパンを登録する' },
  ] },
}

export const ServingTable: Story = {
  name: '卓上 QR の提供チェック',
  args: { device: 'iPad', screens: [
    { image: servingTable, caption: '最初の注文と追加注文で、別々にパンを確認する' },
  ] },
}

export const QrOrders: Story = {
  name: '卓上 QR の追加注文',
  args: { device: 'iPad', screens: [
    { image: tableOrders, caption: '同じテーブルの注文を確認する' },
  ] },
}

export const OrderHistory: Story = {
  name: '取消済みの注文履歴',
  args: { device: 'iPhone', screens: [
    { image: history, caption: '取消後の金額と返金状況を確認する' },
  ] },
}

export const Menu: Story = {
  name: 'メニュー編集',
  args: { device: 'iPhone', screens: [
    { image: availability, caption: '今日の販売状況を切り替える' },
    { image: menuServing, caption: 'いつも付く前菜とパンを登録する' },
    { image: copyChoices, caption: '種類と選択肢を写す' },
    { image: salePeriod, caption: '販売期間を指定する' },
  ] },
}

export const Agent: Story = {
  name: 'Field Agent の回答と操作履歴',
  args: { device: 'iPhone', screens: [
    { image: agentReply, caption: '回答の表と操作の結果を確認する' },
  ] },
}
