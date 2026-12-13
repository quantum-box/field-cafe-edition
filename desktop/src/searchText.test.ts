import { expect, test } from 'vitest'
import { foldForSearch, matchesSearch } from './searchText'

test('hiragana, katakana and half-width katakana find the same item', () => {
  expect(matchesSearch('こーひー', 'アイスコーヒー')).toBe(true)
  expect(matchesSearch('ｺｰﾋｰ', 'アイスコーヒー')).toBe(true)
  expect(matchesSearch('コーヒー', 'アイスこーひー')).toBe(true)
})

test('small kana, voiced marks, long vowels and spaces do not block a match', () => {
  expect(matchesSearch('かふえ', 'カフェラテ')).toBe(true)
  expect(matchesSearch('ぐあば', 'グァバジュース')).toBe(true)
  expect(matchesSearch('はーとらんど', 'ハートランド瓶')).toBe(true)
  expect(matchesSearch('こひ', 'コーヒー')).toBe(true)
  expect(matchesSearch('ワンパスタぼろねーぜ', 'ワンパスタ ボロネーゼ')).toBe(true)
})

test('full-width latin and case are folded', () => {
  expect(matchesSearch('ＩＰＡ', 'craft ipa')).toBe(true)
})

test('searches the description too, and an empty query matches everything', () => {
  expect(matchesSearch('浅煎り', 'カフェラテ', '浅煎り豆のラテ')).toBe(true)
  expect(matchesSearch('  ', 'カフェラテ')).toBe(true)
  expect(matchesSearch('チーズ', 'カフェラテ', null)).toBe(false)
})

test('kanji are compared as written', () => {
  expect(foldForSearch('抹茶ラテ')).toBe('抹茶らて')
  expect(matchesSearch('抹茶', '抹茶ラテ')).toBe(true)
})

test('kanji menu names are found by their reading', () => {
  expect(matchesSearch('ま', '抹茶ラテ')).toBe(true)
  expect(matchesSearch('まっちゃ', '抹茶ラテ')).toBe(true)
  expect(matchesSearch('マッチャ', '抹茶ラテ')).toBe(true)
  expect(matchesSearch('ほうじ', '焙じ茶ラテ')).toBe(true)
  expect(matchesSearch('くろごま', '黒胡麻プリン')).toBe(true)
  expect(matchesSearch('いちご', '苺のパフェ')).toBe(true)
  expect(matchesSearch('こーひー', '水出し珈琲')).toBe(true)
  expect(matchesSearch('ま', 'カフェラテ')).toBe(false)
})
