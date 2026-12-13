/**
 * Loose matching for the menu search boxes.
 *
 * Staff type quickly and inconsistently: 「こーひー」 for 「コーヒー」, half-width
 * 「ｺｰﾋｰ」, 「ＣＡＦＥ」, 「カフエ」 for 「カフェ」, 「ぐあば」 for 「グァバ」. Both the
 * query and the text are folded the same way before comparing:
 *
 * - NFKC: full/half width letters, digits and kana become one form
 * - lower case
 * - katakana → hiragana
 * - small kana → normal kana (ぁ→あ, ゃ→や, っ→つ)
 * - dakuten / handakuten dropped (が→か, ぱ→は)
 * - spaces, the long-vowel mark and middle dots dropped
 *
 * Kanji are also read aloud with a small table of café words (see
 * kanjiReadings.ts), so 「ま」 finds 「抹茶ラテ」 and 「ほうじ」 finds 「焙じ茶」.
 * Kanji outside that table are compared as written.
 */

import { kanjiToReading } from './kanjiReadings'

const SMALL_KANA: Record<string, string> = {
  ぁ: 'あ', ぃ: 'い', ぅ: 'う', ぇ: 'え', ぉ: 'お',
  ゃ: 'や', ゅ: 'ゆ', ょ: 'よ', っ: 'つ', ゎ: 'わ', ゕ: 'か', ゖ: 'け',
}

export function foldForSearch(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[ァ-ヶ]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0x60))
    .replace(/[ぁぃぅぇぉゃゅょっゎゕゖ]/g, (char) => SMALL_KANA[char] ?? char)
    .normalize('NFD')
    .replace(/[゙゚]/g, '')
    .normalize('NFC')
    .replace(/[\sー\-‐・･]/g, '')
}

/** Whether any of `texts` contains `query` once both are folded. An empty query matches everything. */
export function matchesSearch(query: string, ...texts: (string | null | undefined)[]): boolean {
  const needle = foldForSearch(query)
  if (!needle) return true
  return texts.some((text) => {
    if (text == null) return false
    if (foldForSearch(text).includes(needle)) return true
    const reading = kanjiToReading(text)
    return reading !== text && foldForSearch(reading).includes(needle)
  })
}
