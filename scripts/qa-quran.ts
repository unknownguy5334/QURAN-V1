import fs from 'node:fs/promises';
import path from 'node:path';
import {
  loadQuranIndex,
  matchTimedTranscript,
  mergeAyahMatches,
  normalizeArabicToken,
  toArabicIndic,
} from '../server/src/quran.js';
import { getDisplayArabicWords, splitAyahOccurrenceDeterministic, validateVersePhraseList } from '../server/src/quran-phrases.js';

const index = await loadQuranIndex();
if (index.verses.length !== 6236) throw new Error(`Expected 6236 Ayahs, got ${index.verses.length}`);
if (index.flat.length < 70_000) throw new Error(`Arabic token index unexpectedly small (${index.flat.length}).`);

const required = ['1:1', '87:17', '2:282', '112:4'];
for (const ref of required) {
  const verse = index.byRef.get(ref);
  if (!verse?.arabic || !verse.english) throw new Error(`Missing Quran text or supplied translation for ${ref}`);
  if (/<[^>]+>|&#\d+;/i.test(verse.english)) throw new Error(`Translation markup/entities were not decoded for ${ref}`);
  if (!normalizeArabicToken(verse.arabic.split(/\s+/)[0])) throw new Error(`Arabic normalization failed for ${ref}`);
}

const testRefs = ['1:1', '1:2', '1:3', '1:4'];
const timedWords: Array<{ index: number; text: string; start: number; end: number }> = [];
let clock = 0;
for (const ref of testRefs) {
  const verse = index.byRef.get(ref)!;
  for (const text of verse.arabic.split(/\s+/)) {
    timedWords.push({ index: timedWords.length, text, start: clock, end: clock + 0.34 });
    clock += 0.39;
  }
  clock += 0.2;
}
const matched = matchTimedTranscript(timedWords, index).map((item) => `${item.surah}:${item.ayah}`);
for (const ref of testRefs) {
  if (!matched.includes(ref)) throw new Error(`Local timed Quran alignment failed to find ${ref}; found: ${matched.join(', ')}`);
}

// Exhaustive phrase reconstruction sweep over all 6,236 canonical entries.
// Multiple phrase units are allowed; together they must reconstruct the canonical Ayah and translation exactly.
let phraseSweepCount = 0;
for (const verse of index.verses) {
  const wholeSegment = {
    id: `${verse.surah}:${verse.ayah}:qa`,
    surah: verse.surah,
    ayah: verse.ayah,
    start: 0,
    end: 30,
    arabic: verse.arabic,
    english: verse.english,
    confidence: 1,
    source: 'transcript-alignment' as const,
  };
  const captions = splitAyahOccurrenceDeterministic(wholeSegment, verse);
  if (!captions.length) throw new Error(`Full-Quran sweep: no phrase units produced for ${verse.surah}:${verse.ayah}`);
  const expectedArabic = getDisplayArabicWords(verse.arabic);
  const actualArabic = captions.flatMap((caption) => getDisplayArabicWords(caption.arabic));
  if (actualArabic.length !== expectedArabic.length || actualArabic.some((word, i) => normalizeArabicToken(word) !== normalizeArabicToken(expectedArabic[i]))) {
    throw new Error(`Full-Quran sweep: Arabic coverage/order failed for ${verse.surah}:${verse.ayah}`);
  }
  const englishCheck = validateVersePhraseList(captions.map((caption) => ({ arabic: caption.arabic, english: caption.english })), verse.english);
  if (!englishCheck.ok) throw new Error(`Full-Quran sweep: English phrase reconstruction failed for ${verse.surah}:${verse.ayah}: ${englishCheck.reason || 'unknown error'}`);
  phraseSweepCount++;
}
if (phraseSweepCount !== 6236) throw new Error(`Expected 6236 Ayahs in phrase sweep, got ${phraseSweepCount}`);

const finalSegment = {
  id: '87:17:1.0', surah: 87, ayah: 17, start: 1, end: 2,
  arabic: index.byRef.get('87:17')!.arabic,
  english: index.byRef.get('87:17')!.english,
  confidence: 0.95, source: 'transcript-alignment' as const,
};
const merged = mergeAyahMatches([finalSegment], [], 120);
if (merged[0]?.end !== 2) throw new Error('Final Ayah incorrectly remains visible through the entire source video.');
if (toArabicIndic(31) !== '٣١') throw new Error('Arabic-Indic Ayah numbering failed.');

const verse30_41 = index.byRef.get('30:41')!;
const caption30_41 = splitAyahOccurrenceDeterministic({
  id: '30:41:0.0', surah: 30, ayah: 41, start: 0, end: 15,
  arabic: verse30_41.arabic, english: verse30_41.english,
  confidence: 0.95, source: 'transcript-alignment',
}, verse30_41);
const check30_41 = validateVersePhraseList(caption30_41.map((caption) => ({ arabic: caption.arabic, english: caption.english })), verse30_41.english);
if (!caption30_41.length || !check30_41.ok) {
  throw new Error(`30:41 phrase output did not reconstruct the canonical Ayah: ${check30_41.reason || 'empty output'}`);
}

await Promise.all([
  fs.access(path.resolve('data/fonts/Quran-Arabic-DigitalKhatt.otf')),
  fs.access(path.resolve('data/fonts/English-Inter-Italic.ttf')),
]);
console.log(`Quran QA passed: ${index.verses.length} Ayahs, ${phraseSweepCount} ordered Arabic/English phrase-reconstruction checks, ${index.flat.length} Arabic tokens, ${index.ngrams.size} n-gram keys; Quran corpus coverage and local phrase reconstruction work.`);

