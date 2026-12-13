/**
 * Readings of kanji words that show up on café menus.
 *
 * Staff search by sound: 「ま」 should find 「抹茶ラテ」 and 「ほうじ」 should find
 * 「焙じ茶」. The app ships no full reading dictionary (too large for the
 * register), so kanjiReadings.json covers the kanji words cafés actually put on
 * their menus. Longer words are tried first, so 「黒胡麻」 wins over 「黒」.
 *
 * The staff iPhone app reads the same JSON (mobile/src/search.rs). Add a word
 * there when a store's menu has a kanji name staff cannot find by its reading.
 */
import WORDS from './kanjiReadings.json'

const READINGS: Record<string, string> = WORDS

const PATTERN = new RegExp(
  Object.keys(READINGS)
    .sort((a, b) => b.length - a.length)
    .join('|'),
  'g',
)

/** `text` with each known kanji word replaced by its hiragana reading. */
export function kanjiToReading(text: string): string {
  return text.replace(PATTERN, (word) => READINGS[word] ?? word)
}
