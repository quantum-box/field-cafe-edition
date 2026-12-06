import { describe, expect, it } from 'vitest'
import { readCertificateDetails } from './certificate-details'

describe('extracting details from public reception scans', () => {
  it('reads spaced Japanese labels, Gregorian dates, and Japanese eras', () => {
    expect(readCertificateDetails([
      '犬 の 混合 ワク チン 接種 証 明 書',
      '飼い 主 氏 名 架空 花子',
      '飼い 主 の 生年 月 日 昭和 61 年 7 月 14 日',
      '犬 名 モカ',
      '犬 種 トイ プー ドル　性 別 雌（避妊済み）',
      '犬 の 生年 月 日 ２０２１ 年 ３ 月 １６ 日',
    ].join('\n'))).toEqual({
      ownerName: '架空 花子', ownerBirthDate: '1986-07-14', dogName: 'モカ', dogBirthDate: '2021-03-16',
      dogBreed: 'トイプードル', dogSex: 'female',
    })
  })

  it('leaves unlabeled, conflicting, and invalid values blank', () => {
    expect(readCertificateDetails([
      '飼い主氏名: 架空 花子', '飼い主氏名: サンプル 太郎',
      '犬の生年月日: 令和元年4月30日', '飼い主の生年月日: 2021-02-29',
      '生年月日: 2000-10-10', '接種日: 2025年11月10日', '有効期限: 2026年11月10日',
      'Dog’s name: Mocha',
    ].join('\n'))).toEqual({ dogName: 'Mocha' })
  })

  it('reads breed and sex in the dog section without using an owner sex field', () => {
    expect(readCertificateDetails([
      'Owner: Sample Guest',
      'Sex: Female',
      'Dog details',
      'Breed: Labrador Retriever',
      'Gender: Male (neutered)',
    ].join('\n'))).toEqual({ dogBreed: 'Labrador Retriever', dogSex: 'male' })
  })

  it('leaves blank breed boxes and conflicting sex marks empty', () => {
    expect(readCertificateDetails('犬 種 柴 犬　性 別 メス')).toEqual({ dogBreed: '柴犬', dogSex: 'female' })
    expect(readCertificateDetails('犬種:　性別: ♀')).toEqual({ dogSex: 'female' })
    expect(readCertificateDetails('犬種: 不明\n性別: オス / メス')).toEqual({})
    expect(readCertificateDetails('犬の性別: ♂\nペットの性別: メス')).toEqual({})
  })

  it('reads a sex label even when the adjacent breed label is misread', () => {
    expect(readCertificateDetails('犬 名 モカ\nRE 柴犬 性 別 メス')).toEqual({ dogName: 'モカ', dogSex: 'female' })
  })

  it('reads the owner’s address, phone and kana without taking the clinic’s', () => {
    expect(readCertificateDetails([
      '混合 ワクチン 接種 証明 書',
      '飼い主',
      'フリガナ カソウ ハナコ',
      '氏名 架空 花子 電話 ０９０ー１２３４ー５６７８',
      '住所 〒150-0041',
      '東 京 都 渋 谷 区 神 南 1 - 2 - 3 サンプルマンション101',
      '愛犬',
      '名前 モカ',
      '犬種 柴犬',
      '動物病院 サンプル動物病院',
      '住所 〒100-0001 東京都千代田区千代田1-1',
      'TEL 03-1234-5678',
    ].join('\n'))).toEqual({
      ownerName: '架空 花子', ownerNameKana: 'カソウ ハナコ', ownerPhone: '090-1234-5678',
      ownerAddress: { postalCode: '150-0041', state: '東京都', city: '渋谷区', address1: '神南1-2-3', address2: 'サンプルマンション101' },
      dogName: 'モカ', dogBreed: '柴犬',
    })
  })

  it('splits wards, counties and labeled lines in one row', () => {
    expect(readCertificateDetails('飼い主住所 神奈川県横浜市中区山下町1番地2号 飼い主電話 045-123-4567').ownerAddress)
      .toEqual({ state: '神奈川県', city: '横浜市中区', address1: '山下町1番地2号' })
    expect(readCertificateDetails('Owner name: Jane Smith\nOwner phone: +1 415 555 0100\n郵便番号 345-0000\n住所 埼玉県北葛飾郡杉戸町清地2丁目3-4')).toEqual({
      ownerName: 'Jane Smith', ownerPhone: '+14155550100',
      ownerAddress: { postalCode: '345-0000', state: '埼玉県', city: '北葛飾郡杉戸町', address1: '清地2丁目3-4' },
    })
    expect(readCertificateDetails('住所 東京都渋谷区神南1-2-3\n所在地 大阪府大阪市北区梅田1-1').ownerAddress).toBeUndefined()
  })

  it('recognizes a standalone rabies certificate and accepts a record containing combination vaccination', () => {
    expect(readCertificateDetails('犬 の 狂犬 病 予防 注射 済 証\n犬名 モカ')).toEqual({ rabiesOnly: true })
    expect(readCertificateDetails('Rabies Vaccination Certificate\nDog name: Mocha')).toEqual({ rabiesOnly: true })
    expect(readCertificateDetails('狂犬病予防注射済証\n5種混合ワクチン\n犬名 モカ')).toEqual({ dogName: 'モカ' })
  })
})
