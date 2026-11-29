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

  it('recognizes a standalone rabies certificate and accepts a record containing combination vaccination', () => {
    expect(readCertificateDetails('犬 の 狂犬 病 予防 注射 済 証\n犬名 モカ')).toEqual({ rabiesOnly: true })
    expect(readCertificateDetails('Rabies Vaccination Certificate\nDog name: Mocha')).toEqual({ rabiesOnly: true })
    expect(readCertificateDetails('狂犬病予防注射済証\n5種混合ワクチン\n犬名 モカ')).toEqual({ dogName: 'モカ' })
  })
})
