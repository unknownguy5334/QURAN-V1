import test from 'node:test';
import assert from 'node:assert/strict';
import { loadQuranIndex } from './quran.js';
import {
  computeSegmentTextLayout,
  estimateArabicWidthPx,
  estimateEnglishWidthPx,
  formatArabicForDigitalKhatt,
  getTikTokSafeFrame,
  wrapBalancedWords,
} from './text-layout.js';
import { DEFAULT_RENDER_SETTINGS } from './quran-render.js';

const PORTRAIT_W = 576;
const PORTRAIT_H = 1024;

test('Surah Fatir 35:3 (p1 ~00:44-00:50) keeps Arabic on 1 readable line inside TikTok safe bounds', () => {
  const seg = {
    ayah: 3,
    arabic: 'يَـٰٓأَيُّهَا ٱلنَّاسُ ٱذۡكُرُواْ نِعۡمَتَ ٱللَّهِ عَلَيۡكُمۡۚ',
    english: 'O humanity! Remember Allah’s favours upon you.',
    isAyahEnd: false,
  };
  const sf = getTikTokSafeFrame(PORTRAIT_W, PORTRAIT_H);
  for (const scales of [
    { arabicSizeScale: 0.90, englishSizeScale: 0.75, englishMaxWidthPct: 78 },
    { arabicSizeScale: 0.95, englishSizeScale: 0.80, englishMaxWidthPct: 67 },
  ]) {
    const layout = computeSegmentTextLayout({
      width: PORTRAIT_W,
      height: PORTRAIT_H,
      settings: { ...DEFAULT_RENDER_SETTINGS, ...scales },
      segment: seg,
    });
    assert.equal(layout.arLines.length, 1);
    assert.equal(layout.fitsScreen, true);
    assert.ok(estimateArabicWidthPx(layout.arLines[0], layout.arSize) <= sf.maxContentWidth + 1);
    assert.ok(layout.centerX - layout.contentWidth / 2 >= sf.left - 1);
    assert.ok(layout.centerX + layout.contentWidth / 2 <= sf.right + 1);
    assert.ok(layout.enLines.every((l) => estimateEnglishWidthPx(l, layout.enSize) <= layout.maxEnglishWidth + 1));
  }
});

test('Surah Fatir 35:3 (p2 ~00:52-00:55) keeps Arabic on 1 clean line inside TikTok safe width', () => {
  const seg = {
    ayah: 3,
    arabic: 'هَلۡ مِنۡ خَٰلِقٍ غَيۡرُ ٱللَّهِ يَرۡزُقُكُم',
    english: 'Is there any creator other than Allah who provides for you',
    isAyahEnd: false,
  };
  const sf = getTikTokSafeFrame(PORTRAIT_W, PORTRAIT_H);
  for (const scales of [
    { arabicSizeScale: 0.90, englishSizeScale: 0.75, englishMaxWidthPct: 78 },
    { arabicSizeScale: 0.95, englishSizeScale: 0.80, englishMaxWidthPct: 67 },
  ]) {
    const layout = computeSegmentTextLayout({
      width: PORTRAIT_W,
      height: PORTRAIT_H,
      settings: { ...DEFAULT_RENDER_SETTINGS, ...scales },
      segment: seg,
    });
    assert.equal(layout.arLines.length, 1);
    assert.equal(layout.fitsScreen, true);
    assert.ok(estimateArabicWidthPx(layout.arLines[0], layout.arSize) <= sf.maxContentWidth + 1);
  }
});

test('Surah Fatir 35:4 (p3 ~01:16-01:19) keeps Arabic single-line and keeps English ˹...˺ brackets intact', () => {
  const seg = {
    ayah: 4,
    arabic: 'وَإِلَى ٱللَّهِ تُرۡجَعُ ٱلۡأُمُورُ',
    english: 'And to Allah ˹all˺ matters will be returned ˹for judgment˺.',
    isAyahEnd: true,
  };
  for (const scales of [
    { arabicSizeScale: 0.90, englishSizeScale: 0.75, englishMaxWidthPct: 78 },
    { arabicSizeScale: 0.95, englishSizeScale: 0.80, englishMaxWidthPct: 67 },
  ]) {
    const layout = computeSegmentTextLayout({
      width: PORTRAIT_W,
      height: PORTRAIT_H,
      settings: { ...DEFAULT_RENDER_SETTINGS, ...scales },
      segment: seg,
    });
    assert.equal(layout.arLines.length, 1);
    assert.equal(layout.fitsScreen, true);
    for (const line of layout.enLines) {
      const opens = (line.match(/˹/g) || []).length;
      const closes = (line.match(/˺/g) || []).length;
      assert.equal(opens, closes, `Unbalanced ˹...˺ brackets in English line: ${line}`);
      assert.ok(estimateEnglishWidthPx(line, layout.enSize) <= layout.maxEnglishWidth + 1);
    }
  }
});

test('Full canonical Fatir 35:1-5 Ayahs wrap legibly inside TikTok safe bounds', async () => {
  const index = await loadQuranIndex();
  const sf = getTikTokSafeFrame(1080, 1920);
  for (let ayah = 1; ayah <= 5; ayah++) {
    const verse = index.byRef.get(`35:${ayah}`)!;
    const layout = computeSegmentTextLayout({
      width: 1080,
      height: 1920,
      settings: { ...DEFAULT_RENDER_SETTINGS },
      segment: { ayah, arabic: verse.arabic, english: verse.english, isAyahEnd: true },
    });
    assert.ok(layout.arLines.length >= 1 && layout.arLines.length <= 5, `35:${ayah} Arabic must wrap into a readable number of lines (got ${layout.arLines.length})`);
    assert.equal(layout.fitsScreen, true, `35:${ayah} must fit vertically in the TikTok safe frame`);
    assert.ok(layout.bounds.left >= sf.left - 1, `35:${ayah} crossed TikTok left safe edge`);
    assert.ok(layout.bounds.right <= sf.right + 1, `35:${ayah} crossed TikTok right safe edge`);
    assert.equal(layout.arLines.join(' ').replace(/\s+/g, ' ').trim(), `${verse.arabic.trim()} ${['٠','١','٢','٣','٤','٥','٦','٧','٨','٩'][ayah]}`.replace(/\s+/g, ' ').trim(), `35:${ayah} Arabic wrapping must preserve every source word and ayah marker`);
    assert.equal(layout.enLines.join(' ').replace(/\s+/g, ' ').trim(), verse.english.trim().replace(/\s+/g, ' '), `35:${ayah} English wrapping must preserve the full translation`);
    for (const line of layout.enLines) {
      assert.equal((line.match(/˹/g) || []).length, (line.match(/˺/g) || []).length, `35:${ayah} broken translation bracket in ${line}`);
    }
  }
});

test('Half-brackets ˹...˺ and trailing ayah medallion digit never split or orphan across lines', () => {
  const enLines = wrapBalancedWords(
    'There is no god ˹worthy of worship˺ except Him in truth.',
    220,
    17,
    false,
  );
  assert.ok(enLines.length >= 2);
  for (const line of enLines) {
    const opens = (line.match(/˹/g) || []).length;
    const closes = (line.match(/˺/g) || []).length;
    assert.equal(opens, closes, `Unbalanced ˹...˺ brackets in line: ${line}`);
  }

  const arLines = wrapBalancedWords(
    'إِنَّ ٱللَّهَ عَلَىٰ كُلِّ شَيۡءٖ قَدِيرٞ وَهُوَ ٱلۡعَزِيزُ ٱلۡحَكِيمُ ١',
    300,
    44,
    true,
  );
  assert.ok(arLines.length >= 2);
  assert.ok(!/^[\u0660-\u0669]+$/.test(arLines[arLines.length - 1].trim()), 'Ayah digit should not wrap alone');
});

test('Extremely long unsplit verses wrap gracefully in portrait and stay within bounds in landscape', () => {
  const longVerse = {
    ayah: 255,
    arabic: 'ٱللَّهُ لَآ إِلَٰهَ إِلَّا هُوَ ٱلۡحَيُّ ٱلۡقَيُّومُۚ لَا تَأۡخُذُهُۥ سِنَةٞ وَلَا نَوۡمٞۚ لَّهُۥ مَا فِي ٱلسَّمَٰوَٰتِ وَمَا فِي ٱلۡأَرۡضِ',
    english: 'Allah! There is no god ˹worthy of worship˺ except Him, the Ever-Living, All-Sustaining. Neither drowsiness nor sleep overtakes Him.',
    isAyahEnd: false,
  };
  for (const [w, h] of [[720, 1280], [1280, 720]] as const) {
    const layout = computeSegmentTextLayout({
      width: w,
      height: h,
      settings: { ...DEFAULT_RENDER_SETTINGS },
      segment: longVerse,
    });
    if (w < h) {
      assert.ok(layout.arLines.length >= 2, 'Expected long unsplit Ayat al-Kursi clause to wrap in portrait');
    }
    assert.ok(layout.enLines.length >= 2);
    assert.equal(layout.fitsScreen, true);
    for (const [lineIndex, line] of layout.arLines.entries()) {
      assert.ok(estimateArabicWidthPx(line, layout.arSize) * (layout.arLineScaleX[lineIndex] ?? 1) <= layout.maxArabicWidth + 1);
    }
    for (const line of layout.enLines) {
      assert.ok(estimateEnglishWidthPx(line, layout.enSize) <= layout.maxEnglishWidth + 1);
    }
  }
});


test('reference typography keeps portrait English visibly readable beneath Uthmanic Arabic', () => {
  const layout = computeSegmentTextLayout({
    width: 1080,
    height: 1920,
    settings: { ...DEFAULT_RENDER_SETTINGS },
    segment: {
      ayah: 59,
      arabic: 'أَضَاعُوا الصَّلَاةَ',
      english: 'who neglected prayer',
      isAyahEnd: false,
    },
  });
  assert.equal(layout.arLines.length, 1);
  assert.equal(layout.enLines.length, 1);
  assert.ok(layout.enSize >= 40, `Portrait English should remain legible (got ${layout.enSize}px)`);
  assert.ok(layout.arSize >= 40 && layout.arSize <= 47, `Portrait Arabic should match the smaller reference scale (got ${layout.arSize}px)`);
  assert.ok(Math.abs(layout.arSize - layout.enSize) <= 6, 'Portrait Arabic and English should have similar visible scale, as in the references');
  assert.equal(layout.fitsScreen, true);
});

test('near-fitting Arabic stays on one line with a restrained centered horizontal fit', () => {
  const layout = computeSegmentTextLayout({
    width: 1080,
    height: 1920,
    settings: { ...DEFAULT_RENDER_SETTINGS, showAyahNumber: false },
    segment: {
      ayah: 2,
      arabic: 'هُوَ ٱلَّذِي خَلَقَكُم مِّن طِينٖ ثُمَّ قَضَىٰٓ أَجَلٗا وَأَجَلٞ مُّسَمّٗى عِندَهُۥ',
      english: 'He is the One Who created you from clay, then appointed a term.',
      isAyahEnd: false,
    },
  });
  assert.equal(layout.arLines.length, 1);
  assert.ok(layout.arLineScaleX[0] >= 0.88 && layout.arLineScaleX[0] <= 1,
    `Expected a gentle 0.88–1.00 horizontal fit, got ${layout.arLineScaleX[0]}`);
  assert.ok(estimateArabicWidthPx(layout.arLines[0], layout.arSize) * layout.arLineScaleX[0] <= layout.maxArabicWidth + 1);
  assert.equal(layout.fitsScreen, true);
  assert.equal(layout.bounds.withinTikTokSafeZone, true);
});

test('4:3 benchmark layout matches 1280x960 DigitalKhatt2 typography, single-line Arabic, and tight English spacing', () => {
  const benchmarkSettings = {
    ...DEFAULT_RENDER_SETTINGS,
    arabicSizeScale: 1.0,
    englishSizeScale: 1.0,
    lineGapPx: 43,
    englishMaxWidthPct: 86,
    verseRefPosition: 'none' as const,
    textGlowStrength: 0,
    textShadowStrength: 0,
    textStrokeWidthScale: 0,
  };
  for (const seg of [
    {
      ayah: 115,
      arabic: 'أَفَحَسِبۡتُمۡ أَنَّمَا خَلَقۡنَٰكُمۡ عَبَثٗا',
      english: 'Did you then think that We had created you without purpose,',
      isAyahEnd: false,
    },
    {
      ayah: 115,
      arabic: 'وَأَنَّكُمۡ إِلَيۡنَا لَا تُرۡجَعُونَ',
      english: 'and that you would never be returned to Us?”',
      isAyahEnd: true,
    },
    {
      ayah: 116,
      arabic: 'لَآ إِلَٰهَ إِلَّا هُوَ رَبُّ ٱلۡعَرۡشِ ٱلۡكَرِيمِ',
      english: 'There is no god ˹worthy of worship˺ except Him—Lord of the Honourable Throne.',
      isAyahEnd: true,
    },
  ]) {
    const layout = computeSegmentTextLayout({
      width: 1280,
      height: 960,
      settings: benchmarkSettings,
      segment: seg,
    });
    assert.equal(layout.arLines.length, 1, `Expected single-line Arabic on 4:3 benchmark for ayah ${seg.ayah}`);
    assert.equal(layout.arSize, 69, `Expected 69px Arabic on 1280x960 benchmark (got ${layout.arSize})`);
    assert.equal(layout.enSize, 38, `Expected 38px English on 1280x960 benchmark (got ${layout.enSize})`);
    assert.equal(layout.enStep, 44, `Expected 44px English line step on 1280x960 benchmark (got ${layout.enStep})`);
    assert.equal(layout.gap, 57, `Expected 57px Arabic-English slot gap on 1280x960 benchmark (got ${layout.gap})`);
    assert.equal(layout.fitsScreen, true);
    assert.equal(layout.bounds.withinTikTokSafeZone, true);
  }
});

test('Portrait safe frame is centered horizontally at 50% and wraps long English cleanly without tiny font shrink', () => {
  const sf = getTikTokSafeFrame(1080, 1920);
  assert.equal(sf.centerX, 540);
  assert.equal(sf.left + sf.right, 1080);
  assert.ok(sf.right < 918, `Right safe edge ${sf.right} must stay clear of TikTok right rail (>=918)`);

  const shortLayout = computeSegmentTextLayout({
    width: 1080,
    height: 1920,
    settings: { ...DEFAULT_RENDER_SETTINGS },
    segment: {
      ayah: 1,
      arabic: 'ٱلۡحَمۡدُ لِلَّهِ فَاطِرِ ٱلسَّمَٰوَٰتِ وَٱلۡأَرۡضِ',
      english: 'All praise is for Allah,',
      isAyahEnd: false,
    },
  });
  assert.equal(shortLayout.enLines.length, 1);
  assert.equal(shortLayout.centerX, 540);

  for (const longEn of [
    'So do not let the life of this world deceive you,',
    'nor let the Chief Deceiver deceive you about Allah.',
    'How can you then be deluded ˹from the truth˺?',
  ]) {
    const layout = computeSegmentTextLayout({
      width: 1080,
      height: 1920,
      settings: { ...DEFAULT_RENDER_SETTINGS },
      segment: {
        ayah: 5,
        arabic: 'فَلَا تَغُرَّنَّكُمُ ٱلۡحَيَوٰةُ ٱلدُّنۡيَا',
        english: longEn,
        isAyahEnd: false,
      },
    });
    assert.equal(layout.centerX, 540);
    assert.ok(layout.enLines.length >= 2, `Expected "${longEn}" to wrap into >=2 lines, got ${JSON.stringify(layout.enLines)}`);
    assert.ok(layout.enSize >= 24, `Expected readable English font >= 24px on 1080p, got ${layout.enSize}px`);
    assert.ok(layout.bounds.left >= sf.left && layout.bounds.right <= sf.right);
  }
});

test('formatArabicForDigitalKhatt remaps all 4 missing ar.json marks to native DigitalKhatt2 open tanween / madda', () => {
  const input = 'سَلَٰم\u065E قَوۡل\u0657ا مِّن رَّبّ\u0656 رَّحِيم\u0656 يَسۡجُدُونَ\u06E4۩';
  const out = formatArabicForDigitalKhatt(input);
  assert.equal(out, 'سَلَٰم\u08F1 قَوۡل\u08F0ا مِّن رَّبّ\u08F2 رَّحِيم\u08F2 يَسۡجُدُونَ\u0653۩');
  assert.equal(/[\u0656\u0657\u065E\u06E4]/.test(out), false);
});
