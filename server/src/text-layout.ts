export interface TextLayoutSettingsInput {
  arabicSizeScale: number;
  englishSizeScale: number;
  lineGapPx: number;
  verticalPositionPct: number;
  englishMaxWidthPct: number;
  englishLetterSpacing: number;
  englishCase: 'original' | 'lowercase' | 'uppercase';
  showEnglish: boolean;
  showAyahNumber: boolean;
  verseRefPosition: 'none' | 'above-arabic' | 'below-english' | 'top-corner' | 'bottom-corner';
  textBackdrop: 'none' | 'soft-pill' | 'glass-card';
  lockFontSize?: boolean;
}

export interface TextLayoutSegmentInput {
  ayah: number;
  arabic: string;
  english: string;
  isAyahEnd?: boolean;
}

export interface TikTokSafeFrame {
  left: number;
  right: number;
  top: number;
  bottom: number;
  centerX: number;
  maxContentWidth: number;
  maxContentHeight: number;
  isPortrait: boolean;
}

export interface TextBoundsBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
  withinTikTokSafeZone: boolean;
  violations: string[];
}

export interface ComputedTextLayout {
  displayArabic: string;
  displayEnglish: string;
  showAyahNumber: boolean;
  arSize: number;
  enSize: number;
  arLines: string[];
  /** Horizontal fit transform per Arabic line (1 = unchanged); used to keep near-fitting Arabic on one line. */
  arLineScaleX: number[];
  enLines: string[];
  arStep: number;
  enStep: number;
  gap: number;
  groupHeight: number;
  totalStackHeight: number;
  stackTop: number;
  top: number;
  centerX: number;
  contentWidth: number;
  maxArabicWidth: number;
  maxEnglishWidth: number;
  fitsScreen: boolean;
  refSize: number;
  refBlockHeight: number;
  safeFrame: TikTokSafeFrame;
  bounds: TextBoundsBox;
  arabicUnwrappedWidthPx: number;
}

const MAX_ARABIC_HORIZONTAL_COMPRESSION = 0.88;
const ARABIC_FIT_HEADROOM = 0.985;

const AR_MARKS_RE = /[\u064B-\u065F\u0670\u06D6-\u06DC\u06DF-\u06ED\u08D3-\u08FF\u2009]/g;
const AR_TRAILING_WAQF_RE = /[\u06D6-\u06DC\u06DF-\u06E4\u06E7\u06E8\u06EA-\u06ED،؛؟.]$/;
const AR_TANWIN_RE = /[\u064B\u064C\u064D\u0618-\u061A\u08F0-\u08F2\u06D6-\u06ED]*[\u064B\u064C\u064D]$/;

const AR_THIN = new Set('اأإآٱل');
const AR_SLIM = new Set('رزدذوةىء');
const AR_MED_THIN = new Set('بتثني');
const AR_WIDE = new Set('سشصضطظغعخجحقك');

const EN_THIN = new Set("ilI1.,'!?;:| ");
const EN_SLIM = new Set('tfjr˹˺()-/');
const EN_WIDE = new Set('mwMWQOGDHUNBR@%—–');

// Arabic grammatical binders where breaking leaves an incomplete phrase.
const ARABIC_BINDER_WORDS = new Set([
  'من', 'في', 'على', 'الي', 'إلي', 'إلى', 'الى', 'عن', 'مع', 'بين', 'عند', 'لدي', 'لدى',
  'غير', 'مثل', 'كل', 'بعض', 'ذو', 'ذي', 'ذات', 'اولي', 'أولي', 'اولو', 'أولو', 'الذي',
  'التي', 'الذين', 'اللائي', 'اللاتي', 'يا', 'يأيها', 'ياأيها', 'أيها', 'ايها', 'ان', 'أن',
  'إن', 'لا', 'ما', 'لم', 'لن', 'قد', 'هل', 'بل', 'لو', 'لولا', 'اذا', 'إذا', 'اذ', 'إذ',
  'فلا', 'وما', 'ولا', 'وان', 'وإن', 'فإن', 'فان', 'كأن', 'كان', 'ليس', 'لعل', 'ليت',
]);

// Construct-state heads (iḍāfah) that bind tightly to the immediately following noun / Allah.
const ARABIC_CONSTRUCT_HEADS = new Set([
  'نعمت', 'نعمة', 'وعد', 'رحمت', 'رحمة', 'عذاب', 'سبيل', 'كتاب', 'رسول', 'رسل',
  'باذن', 'بإذن', 'غير', 'عند', 'ذكر', 'خلق', 'فضل', 'امر', 'أمر', 'آيات', 'ايات',
  'كلمات', 'عباد', 'اولياء', 'أولياء', 'فاطر', 'جاعل', 'رب', 'ملك', 'اله', 'إله',
  'اهل', 'أهل', 'اصحاب', 'أصحاب', 'الحمد', 'حياه', 'حياة', 'الحياه', 'الحياة', 'الي', 'إلى',
]);

// Strong Arabic pause / clause starters that read naturally at the start of line 2.
const ARABIC_CLAUSE_STARTERS = new Set([
  'غير', 'الذي', 'الذين', 'التي', 'وهو', 'وهم', 'وهي', 'فلا', 'ولا', 'وما', 'وان', 'وإن',
  'فإن', 'فان', 'فلما', 'ثم', 'بل', 'او', 'أو', 'ام', 'أم', 'حتى', 'اذ', 'إذ', 'اذا', 'إذا',
  'اذكروا', 'اذكرو', 'فاعلموا', 'واتقوا', 'ان', 'إن',
]);

const EN_TIGHT_BIGRAMS = new Set([
  'other|than', 'more|than', 'less|than', 'rather|than', 'instead|of', 'apart|from', 'because|of',
  'will|be', 'has|been', 'have|been', 'had|been', 'would|be', 'could|be', 'should|be',
  'shall|be', 'may|be', 'might|be', 'can|be', 'must|be', 'to|be',
  'is|there', 'there|is', 'there|are', 'no|god', 'none|but', 'who|provides', 'provides|for',
  'for|the', 'of|the', 'in|the', 'from|the', 'to|the', 'on|the', 'by|the', 'at|the',
  'with|the', 'as|the', 'of|this', 'all|matters', 'chief|deceiver', 'do|not', 'will|not',
  'returned|for', 'sent|before', 'before|you', 'upon|you', 'originator|of', 'creator|of',
]);

const EN_BOUNDARY_PREPOSITIONS_OR_RELATIVES = new Set([
  'other', 'except', 'without', 'instead', 'unless', 'until', 'because', 'although',
  'whereas', 'while', 'whenever', 'wherever', 'before', 'after',
]);

const EN_MODAL_AUXILIARIES = new Set(['will', 'shall', 'would', 'could', 'should', 'must', 'may', 'might', 'can']);

export function getTikTokSafeFrame(width: number, height: number): TikTokSafeFrame {
  const safeW = Math.max(180, width);
  const safeH = Math.max(180, height);
  const isPortrait = safeH >= safeW;
  if (isPortrait) {
    // Portrait 9:16 TikTok UI clearance while preserving natural horizontal centering:
    // - Right rail (profile avatar, like, comment, bookmark, share): sits at x >= 85.0%
    // - Symmetric margins around centerX = 50% keep x in [15.8% .. 84.2%], well clear of right rail
    // - Bottom description, audio ticker & tab bar: occupies y >= 73%
    // - Top navigation tabs & status bar: occupies y <= 11%
    const right = Math.round(safeW * 0.846);
    const centerX = Math.round(safeW * 0.500);
    const left = Math.max(0, safeW - right);
    const top = Math.round(safeH * 0.115);
    const bottom = Math.round(safeH * 0.720);
    const maxContentWidth = Math.max(120, Math.min(right - left, 2 * Math.min(centerX - left, right - centerX)));
    return {
      left,
      right,
      top,
      bottom,
      centerX,
      maxContentWidth,
      maxContentHeight: Math.max(120, bottom - top),
      isPortrait: true,
    };
  }
  const left = Math.round(safeW * 0.06);
  const right = Math.round(safeW * 0.94);
  const top = Math.round(safeH * 0.08);
  const bottom = Math.round(safeH * 0.92);
  const centerX = Math.round(safeW * 0.5);
  return {
    left,
    right,
    top,
    bottom,
    centerX,
    maxContentWidth: Math.max(180, right - left),
    maxContentHeight: Math.max(120, bottom - top),
    isPortrait: false,
  };
}

export function toArabicIndicDigits(value: number): string {
  return String(value).replace(/[0-9]/g, (d) => String.fromCharCode(0x0660 + Number(d)));
}

/**
 * Remap the 4 Tanzil/KFGQPC Uthmani combining marks absent from the
 * `DigitalKhatt Madina Quranic AyahNum` font cmap to their native DigitalKhatt2
 * Unicode equivalents at display/render time without mutating canonical data.
 *   - U+0656 (1,935× in ar.json) -> U+08F2 ARABIC OPEN KASRATAN
 *   - U+0657 (2,901× in ar.json) -> U+08F0 ARABIC OPEN FATHATAN
 *   - U+065E (1,807× in ar.json) -> U+08F1 ARABIC OPEN DAMMATAN
 *   - U+06E4 (   26× in ar.json) -> U+0653 ARABIC MADDAH ABOVE
 */
export function formatArabicForDigitalKhatt(text: string): string {
  return text
    .replace(/\u0656/g, '\u08F2')
    .replace(/\u0657/g, '\u08F0')
    .replace(/\u065E/g, '\u08F1')
    .replace(/\u06E4/g, '\u0653');
}

export function applyEnglishCase(text: string, mode: 'original' | 'lowercase' | 'uppercase'): string {
  if (mode === 'lowercase') return text.toLowerCase();
  if (mode === 'uppercase') return text.toUpperCase();
  return text;
}

export function normalizeArabicWordBare(word: string): string {
  return word
    .normalize('NFKC')
    .replace(AR_MARKS_RE, '')
    .replace(/[\u06DD\u0660-\u0669\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[^\u0600-\u06FF]/g, '');
}

/**
 * Calibrated width estimation for DigitalKhatt Madina Quranic AyahNum including Uthmani diacritics,
 * dagger-alefs (ٰ), small waw/yeh (ۥ/ۦ), maddah (ٓ), tanwin, waqf marks, and auto-ligated Ayah medallions.
 */
export function estimateArabicWidthPx(text: string, fontSizePx: number): number {
  const words = text.normalize('NFKC').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return 0;
  let units = 0;
  for (let wi = 0; wi < words.length; wi++) {
    if (wi > 0) units += 0.27;
    const rawFull = words[wi];

    // Trailing/standalone Ayah number: DigitalKhatt renders digits inside an ornamental medallion glyph.
    const cleanDigits = rawFull.replace(/[\u06DD\u06DE\u06E9\s]/g, '');
    if (/^[\u0660-\u0669]+$/.test(cleanDigits)) {
      units += 1.08 + Math.max(0, cleanDigits.length - 1) * 0.28;
      continue;
    }

    // Measure spacing/expanding Uthmani diacritics & stop marks that add glyph overhang/kerning width.
    const daggerAlefCount = (rawFull.match(/\u0670/g) || []).length;
    const smallLetterCount = (rawFull.match(/[\u06E5\u06E6]/g) || []).length;
    const waqfMarkCount = (rawFull.match(/[\u06D6-\u06DC\u06DF-\u06E4]/g) || []).length;
    const wideMarkCount = (rawFull.match(/[\u0653\u064B-\u064D]/g) || []).length;

    const rawWord = rawFull.replace(AR_MARKS_RE, '');
    const compact = rawWord.replace(/ٱ?لل?ه/g, '¤');
    for (let i = 0; i < compact.length; i++) {
      const ch = compact[i];
      const isLast = i === compact.length - 1;
      if (ch === '¤') { units += 0.80; continue; }
      if (ch === 'ـ') { units += 0.22; continue; }
      if (ch === '\u06DD') { units += 0.96; continue; }
      if (ch >= '\u0660' && ch <= '\u0669') { units += 0.42; continue; }
      if (ch === 'ل' && i + 1 < compact.length && 'اأإآٱ'.includes(compact[i + 1])) {
        units += 0.40;
        i++;
        continue;
      }
      if (AR_WIDE.has(ch)) units += isLast ? 0.56 : 0.44;
      else if (AR_THIN.has(ch)) units += 0.22;
      else if (AR_SLIM.has(ch)) units += 0.34;
      else if (AR_MED_THIN.has(ch)) units += isLast ? 0.44 : 0.26;
      else units += isLast ? 0.46 : 0.35;
    }

    units += daggerAlefCount * 0.08;
    units += smallLetterCount * 0.08;
    units += waqfMarkCount * 0.12;
    units += Math.min(0.14, wideMarkCount * 0.04);
  }
  // Empirically calibrated against librsvg/HarfBuzz rendered pixel bounds for DigitalKhatt Madina Quranic AyahNum.
  return units * fontSizePx * 1.24;
}

export function estimateEnglishWidthPx(text: string, fontSizePx: number, letterSpacingPx = 0): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  let units = 0;
  for (const ch of trimmed) {
    if (ch === ' ') units += 0.26;
    else if (EN_THIN.has(ch)) units += 0.27;
    else if (EN_SLIM.has(ch)) units += 0.36;
    else if (EN_WIDE.has(ch)) units += 0.74;
    else if (ch >= 'A' && ch <= 'Z') units += 0.62;
    else units += 0.52;
  }
  return units * fontSizePx * 1.05 + Math.max(0, trimmed.length - 1) * letterSpacingPx;
}

export function estimateTextWidthPx(
  text: string,
  fontSizePx: number,
  isArabic: boolean,
  letterSpacingPx = 0,
): number {
  return isArabic
    ? estimateArabicWidthPx(text, fontSizePx)
    : estimateEnglishWidthPx(text, fontSizePx, letterSpacingPx);
}

/** Merge trailing Ayah-number medallion token onto the last Arabic word so it never wraps alone. */
function tokenizeArabicUnits(text: string): string[] {
  const raw = text.trim().split(/\s+/).filter(Boolean);
  if (raw.length >= 2 && /^\u06DD?[\u0660-\u0669]+$/.test(raw[raw.length - 1])) {
    const merged = raw.slice(0, -1);
    merged[merged.length - 1] = `${merged[merged.length - 1]}\u00A0${raw[raw.length - 1]}`;
    return merged;
  }
  return raw;
}

/** Group short half-bracketed English spans (`˹all˺`, `˹for judgment˺.`) as atomic wrapping tokens. */
function tokenizeEnglishUnits(text: string): string[] {
  const raw = text.trim().split(/\s+/).filter(Boolean);
  const units: string[] = [];
  let i = 0;
  while (i < raw.length) {
    const tok = raw[i];
    if (tok.includes('˹') && !tok.includes('˺')) {
      let endIdx = i + 1;
      while (endIdx < raw.length && !raw[endIdx].includes('˺')) {
        endIdx++;
      }
      if (endIdx < raw.length && endIdx - i <= 2) {
        units.push(raw.slice(i, endIdx + 1).join(' '));
        i = endIdx + 1;
        continue;
      }
    }
    units.push(tok);
    i++;
  }
  return units;
}

function cleanEnglishToken(tok: string): string {
  return tok.toLowerCase().replace(/^[^a-z]+|[^a-z]+$/g, '');
}

function scoreArabicTwoLineSplit(
  units: string[],
  splitIdx: number,
  maxWidthPx: number,
  fontSizePx: number,
): number {
  const line1 = units.slice(0, splitIdx).join(' ');
  const line2 = units.slice(splitIdx).join(' ');
  const w1 = estimateArabicWidthPx(line1, fontSizePx);
  const w2 = estimateArabicWidthPx(line2, fontSizePx);
  if (w1 > maxWidthPx || w2 > maxWidthPx) return Infinity;

  let score = Math.abs(w1 - w2);
  const leftCount = splitIdx;
  const rightCount = units.length - splitIdx;

  // Strongly penalize 1-word orphan lines when there are >= 4 words.
  if (units.length >= 4 && (leftCount === 1 || rightCount === 1)) {
    score += maxWidthPx * 0.72;
  }

  const prevRaw = units[splitIdx - 1];
  const nextRaw = units[splitIdx];
  const prevBare = normalizeArabicWordBare(prevRaw);
  const nextBare = normalizeArabicWordBare(nextRaw);

  if (AR_TRAILING_WAQF_RE.test(prevRaw)) {
    score -= maxWidthPx * 0.38;
  }

  if (splitIdx >= 2) {
    const prev2Bare = normalizeArabicWordBare(units[splitIdx - 2]);
    const isVocativeOpen = prev2Bare.startsWith('يا') || prev2Bare.startsWith('يايها') || prev2Bare.startsWith('ياايها') || prev2Bare === 'ايها';
    if (isVocativeOpen && (prevBare === 'الناس' || prevBare === 'امنوا' || prevBare === 'ابراهيم' || prevBare === 'موسي' || prevBare === 'زكريا' || prevBare === 'بني' || prevBare === 'ربنا')) {
      score -= maxWidthPx * 0.34;
    }
  }

  if (AR_TANWIN_RE.test(prevRaw) && ARABIC_CLAUSE_STARTERS.has(nextBare)) {
    score -= maxWidthPx * 0.24;
  }

  if (ARABIC_BINDER_WORDS.has(prevBare)) {
    score += maxWidthPx * 0.48;
  }
  if (ARABIC_CONSTRUCT_HEADS.has(prevBare) && (nextBare === 'الله' || nextBare === 'لله' || nextBare === 'الدنيا' || nextBare === 'الارض')) {
    score += maxWidthPx * 0.52;
  }
  if ((prevBare === 'اذكروا' || prevBare === 'يعلم' || prevBare === 'يفتح' || prevBare === 'يرزقكم') && ARABIC_CONSTRUCT_HEADS.has(nextBare)) {
    score += maxWidthPx * 0.14;
  }

  return score;
}

function scoreEnglishTwoLineSplit(
  units: string[],
  splitIdx: number,
  maxWidthPx: number,
  fontSizePx: number,
  letterSpacingPx: number,
): number {
  const line1 = units.slice(0, splitIdx).join(' ');
  const line2 = units.slice(splitIdx).join(' ');
  const w1 = estimateEnglishWidthPx(line1, fontSizePx, letterSpacingPx);
  const w2 = estimateEnglishWidthPx(line2, fontSizePx, letterSpacingPx);
  if (w1 > maxWidthPx || w2 > maxWidthPx) return Infinity;

  let score = Math.abs(w1 - w2);
  const leftWords = line1.split(/\s+/).length;
  const rightWords = line2.split(/\s+/).length;

  if (units.length >= 4 && (splitIdx === 1 || units.length - splitIdx === 1)) {
    score += maxWidthPx * 0.65;
  }
  if (leftWords <= 1 || rightWords <= 1) {
    score += maxWidthPx * 0.55;
  }

  const prevTok = units[splitIdx - 1];
  const nextTok = units[splitIdx];
  const prevClean = cleanEnglishToken(prevTok);
  const nextClean = cleanEnglishToken(nextTok);

  if (/[!?.:;—]$/.test(prevTok)) {
    score -= maxWidthPx * 0.46;
  } else if (/,$/.test(prevTok)) {
    score -= maxWidthPx * 0.34;
  }

  if (EN_BOUNDARY_PREPOSITIONS_OR_RELATIVES.has(nextClean)) {
    score -= maxWidthPx * 0.36;
  } else if (nextClean === 'who' || nextClean === 'which' || nextClean === 'whom' || nextClean === 'whose') {
    score -= maxWidthPx * 0.10;
  }

  if (EN_TIGHT_BIGRAMS.has(`${prevClean}|${nextClean}`)) {
    score += maxWidthPx * 0.50;
  }
  if (EN_MODAL_AUXILIARIES.has(nextClean) && !/[,!?;:.]$/.test(prevTok)) {
    score += maxWidthPx * 0.22;
  }
  if (['a', 'an', 'the', 'my', 'your', 'his', 'her', 'their', 'our', 'to', 'of', 'in', 'for', 'from', 'with', 'than'].includes(prevClean)) {
    score += maxWidthPx * 0.38;
  }

  return score;
}

export function wrapBalancedWords(
  text: string,
  maxWidthPx: number,
  fontSizePx: number,
  isArabic: boolean,
  letterSpacingPx = 0,
  options?: { forceTwoLines?: boolean },
): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [''];

  const units = isArabic ? tokenizeArabicUnits(trimmed) : tokenizeEnglishUnits(trimmed);
  if (units.length <= 1) return [units.join(' ').replace(/\u00A0/g, ' ')];

  const singleWidth = estimateTextWidthPx(trimmed, fontSizePx, isArabic, letterSpacingPx);
  const needsWrap = singleWidth > maxWidthPx || Boolean(options?.forceTwoLines);

  if (!needsWrap) {
    return [units.join(' ').replace(/\u00A0/g, ' ')];
  }

  let bestSplit = -1;
  let bestScore = Infinity;
  for (let i = 1; i < units.length; i++) {
    const score = isArabic
      ? scoreArabicTwoLineSplit(units, i, maxWidthPx, fontSizePx)
      : scoreEnglishTwoLineSplit(units, i, maxWidthPx, fontSizePx, letterSpacingPx);
    if (score < bestScore) {
      bestScore = score;
      bestSplit = i;
    }
  }
  if (bestSplit > 0) {
    return [
      units.slice(0, bestSplit).join(' ').replace(/\u00A0/g, ' '),
      units.slice(bestSplit).join(' ').replace(/\u00A0/g, ' '),
    ];
  }

  const greedyLines: string[] = [];
  let current = units[0];
  for (let i = 1; i < units.length; i++) {
    const candidate = `${current} ${units[i]}`;
    if (estimateTextWidthPx(candidate, fontSizePx, isArabic, letterSpacingPx) <= maxWidthPx) {
      current = candidate;
    } else {
      greedyLines.push(current.replace(/\u00A0/g, ' '));
      current = units[i];
    }
  }
  greedyLines.push(current.replace(/\u00A0/g, ' '));

  if (greedyLines.length === 3 && units.length >= 4) {
    let bestI = -1;
    let bestJ = -1;
    let best3Score = Infinity;
    for (let i = 1; i < units.length - 1; i++) {
      const a = units.slice(0, i).join(' ');
      const wa = estimateTextWidthPx(a, fontSizePx, isArabic, letterSpacingPx);
      if (wa > maxWidthPx) break;
      for (let j = i + 1; j < units.length; j++) {
        const b = units.slice(i, j).join(' ');
        const c = units.slice(j).join(' ');
        const wb = estimateTextWidthPx(b, fontSizePx, isArabic, letterSpacingPx);
        const wc = estimateTextWidthPx(c, fontSizePx, isArabic, letterSpacingPx);
        if (wb > maxWidthPx || wc > maxWidthPx) continue;
        const maxW = Math.max(wa, wb, wc);
        const minW = Math.min(wa, wb, wc);
        const orphanPenalty = units.length - j === 1 ? maxWidthPx * 0.45 : 0;
        const score = (maxW - minW) + orphanPenalty;
        if (score < best3Score) {
          best3Score = score;
          bestI = i;
          bestJ = j;
        }
      }
    }
    if (bestI > 0 && bestJ > bestI) {
      return [
        units.slice(0, bestI).join(' ').replace(/\u00A0/g, ' '),
        units.slice(bestI, bestJ).join(' ').replace(/\u00A0/g, ' '),
        units.slice(bestJ).join(' ').replace(/\u00A0/g, ' '),
      ];
    }
  }

  return greedyLines;
}

/** Detect an explicit internal sentence break (e.g. `O humanity! Remember...`) suitable for balanced 2-line English composition. */
function hasCleanInternalSentenceBreak(englishText: string, maxEnglishWidth: number, enSize: number, enLetterSpacing: number): boolean {
  const units = tokenizeEnglishUnits(englishText);
  if (units.length < 5) return false;
  for (let i = 2; i <= units.length - 3; i++) {
    if (/[!?]$/.test(units[i - 1])) {
      const l1 = units.slice(0, i).join(' ');
      const l2 = units.slice(i).join(' ');
      if (
        estimateEnglishWidthPx(l1, enSize, enLetterSpacing) <= maxEnglishWidth &&
        estimateEnglishWidthPx(l2, enSize, enLetterSpacing) <= maxEnglishWidth
      ) {
        return true;
      }
    }
  }
  return false;
}

export function computeSegmentTextLayout(args: {
  width: number;
  height: number;
  settings: TextLayoutSettingsInput;
  segment: TextLayoutSegmentInput;
}): ComputedTextLayout {
  const { width, height, settings, segment } = args;
  const safeFrame = getTikTokSafeFrame(width, height);
  const isPortrait = safeFrame.isPortrait;
  const resolutionScale = Math.min(width, height) / 720;
  const backdropPadHalf = settings.textBackdrop !== 'none'
    ? Math.round(Math.min(width, height) * 0.020)
    : 0;

  // Use the full TikTok-safe horizontal width (minus optional card padding) so Arabic stays on ONE line ~99% of the time.
  const maxArabicWidth = Math.max(140, Math.floor(safeFrame.maxContentWidth - backdropPadHalf * 2));

  // English stays centered within the TikTok-safe zone, wraps cleanly before hitting the right rail,
  // and honors user tightening (`englishMaxWidthPct`).
  const userEnWidthPx = Math.floor(width * (Math.min(92, Math.max(40, settings.englishMaxWidthPct)) / 100) - backdropPadHalf * 2);
  const maxEnglishWidth = Math.max(130, Math.min(Math.round(maxArabicWidth * 0.86), userEnWidthPx));

  const baseArSize = Math.max(
    18,
    Math.round((isPortrait ? width * 0.040 : Math.min(width * 0.055, height * 0.072)) * settings.arabicSizeScale),
  );
  const baseEnSize = Math.max(
    9,
    Math.round((isPortrait ? width * 0.044 : Math.min(width * 0.030, height * 0.040)) * settings.englishSizeScale),
  );
  // Avoid shrinking a line below a readable floor, but never let the floor exceed its target size.
  const comfortSingleLineArFloor = Math.min(
    baseArSize,
    Math.max(Math.round(24 * resolutionScale), Math.round(baseArSize * 0.73)),
  );
  const minArSize = Math.max(Math.round(23 * resolutionScale), Math.round(baseArSize * 0.60));
  const minEnSize = Math.max(10, Math.round(baseEnSize * 0.82));

  const hasTopRef = settings.verseRefPosition === 'above-arabic';
  const hasBotRef = settings.verseRefPosition === 'below-english';
  const refSize = Math.max(11, Math.round(Math.min(width, height) * 0.022));
  const gap = settings.showEnglish ? Math.max(4, Math.round(settings.lineGapPx * resolutionScale)) : 0;
  const refBlockHeight = Math.round(refSize * 1.2 + gap * 0.9);
  const extraRefHeight = (hasTopRef ? refBlockHeight : 0) + (hasBotRef ? refBlockHeight : 0);

  const maxStackHeight = Math.max(110, safeFrame.maxContentHeight - Math.round(height * 0.015));
  const maxGroupHeight = Math.max(90, maxStackHeight - extraRefHeight);
  const maxEnLinesTarget = isPortrait ? 3 : 3;
  const enLetterSpacing = Number((settings.englishLetterSpacing * resolutionScale).toFixed(2));

  const showAyahNumber = settings.showAyahNumber && segment.isAyahEnd !== false;
  const displayArabic = showAyahNumber
    ? `${segment.arabic.trim()} ${toArabicIndicDigits(segment.ayah)}`
    : segment.arabic.trim();
  const displayEnglish = applyEnglishCase(segment.english.trim(), settings.englishCase);

  const lockFontSize = Boolean(settings.lockFontSize);
  // Step 1: Prefer one Arabic line, as in the supplied manual edits. When lockFontSize is true,
  // NEVER shrink or horizontally compress Arabic or English — keep exact constant font sizes across
  // every subtitle in the video (long ayahs are split into consecutive subtitle phrases upstream).
  const singleLineWidthAtBase = estimateArabicWidthPx(displayArabic, baseArSize);
  let arSize = baseArSize;
  if (!lockFontSize && singleLineWidthAtBase > maxArabicWidth && singleLineWidthAtBase > 0) {
    const idealFitArSize = Math.floor((baseArSize * maxArabicWidth * ARABIC_FIT_HEADROOM) / singleLineWidthAtBase);
    arSize = Math.max(comfortSingleLineArFloor, Math.min(baseArSize, idealFitArSize));
    while (arSize > comfortSingleLineArFloor && estimateArabicWidthPx(displayArabic, arSize) > maxArabicWidth * ARABIC_FIT_HEADROOM) {
      arSize--;
    }
  }

  let enSize = baseEnSize;
  let arLines: string[] = [];
  let enLines: string[] = [];
  let arStep = 0;
  let enStep = 0;
  let groupHeight = 0;

  while (true) {
    const forceEnSentenceSplit =
      settings.showEnglish &&
      hasCleanInternalSentenceBreak(displayEnglish, maxEnglishWidth, enSize, enLetterSpacing);
    enLines = settings.showEnglish
      ? wrapBalancedWords(displayEnglish, maxEnglishWidth, enSize, false, enLetterSpacing, {
          forceTwoLines: forceEnSentenceSplit,
        })
      : [];

    // Keep a near-fitting Ayah on one line using a very small centered X-scale adjustment when unlocked.
    // When lockFontSize is enabled, never compress horizontally and never shrink font size.
    const oneLineWidth = estimateArabicWidthPx(displayArabic, arSize);
    const oneLineScale = oneLineWidth > 0
      ? Math.min(1, (maxArabicWidth * ARABIC_FIT_HEADROOM) / oneLineWidth)
      : 1;
    if (oneLineScale >= (lockFontSize ? 1 : MAX_ARABIC_HORIZONTAL_COMPRESSION)) {
      arLines = [displayArabic];
    } else {
      arLines = wrapBalancedWords(displayArabic, maxArabicWidth, arSize, true, 0);
    }

    arStep = Math.round(arSize * (isPortrait ? 1.32 : 1.30));
    enStep = Math.round(enSize * (isPortrait ? 1.24 : 1.16));
    groupHeight = arLines.length * arStep + (settings.showEnglish ? gap + enLines.length * enStep : 0);

    if (lockFontSize) break;

    const tooTall = groupHeight > maxGroupHeight;
    const tooManyEnLines = settings.showEnglish && enLines.length > maxEnLinesTarget && enSize > minEnSize;
    if ((!tooTall && !tooManyEnLines) || (arSize <= minArSize && enSize <= minEnSize)) {
      break;
    }
    if (tooManyEnLines && !tooTall) {
      enSize = Math.max(minEnSize, enSize - 1);
    } else {
      arSize = Math.max(minArSize, arSize - Math.max(1, Math.floor(baseArSize * 0.04)));
      enSize = Math.max(minEnSize, enSize - Math.max(1, Math.floor(baseEnSize * 0.04)));
    }
    if (arSize === minArSize && enSize === minEnSize) break;
  }

  // Landscape references make Arabic distinctly larger (~1.8x in benchmark); portrait keeps near-equal line sizes.
  if (!lockFontSize && !isPortrait && settings.showEnglish && arSize < Math.round(enSize * 1.42)) {
    enSize = Math.max(minEnSize, Math.floor(arSize / 1.42));
    const forceEnSentenceSplit = hasCleanInternalSentenceBreak(displayEnglish, maxEnglishWidth, enSize, enLetterSpacing);
    enLines = wrapBalancedWords(displayEnglish, maxEnglishWidth, enSize, false, enLetterSpacing, {
      forceTwoLines: forceEnSentenceSplit,
    });
    enStep = Math.round(enSize * 1.16);
    groupHeight = arLines.length * arStep + gap + enLines.length * enStep;
  }

  const totalStackHeight = groupHeight + extraRefHeight;

  // Position vertically cleanly within TikTok safe top/bottom bounds
  const centerTargetY = height * (settings.verticalPositionPct / 100);
  const clampedStackTop = Math.max(
    safeFrame.top,
    Math.min(safeFrame.bottom - totalStackHeight, Math.floor(centerTargetY - totalStackHeight / 2)),
  );
  const stackTop = clampedStackTop;
  const top = stackTop + (hasTopRef ? refBlockHeight : 0);

  const arLineScaleX = lockFontSize
    ? arLines.map(() => 1)
    : arLines.map((line) => {
        const rawWidth = estimateArabicWidthPx(line, arSize);
        return rawWidth > maxArabicWidth && rawWidth > 0
          ? Math.max(0.01, Math.min(1, (maxArabicWidth * ARABIC_FIT_HEADROOM) / rawWidth))
          : 1;
      });
  const maxArLineW = Math.max(...arLines.map((l, i) => estimateArabicWidthPx(l, arSize) * arLineScaleX[i]), 32);
  const maxEnLineW = settings.showEnglish && enLines.length
    ? Math.max(...enLines.map((l) => estimateEnglishWidthPx(l, enSize, enLetterSpacing)), 32)
    : 0;
  const rawContentWidth = Math.ceil(Math.max(maxArLineW, maxEnLineW)) + backdropPadHalf * 2;
  const contentWidth = Math.min(safeFrame.maxContentWidth, rawContentWidth);

  const halfSpan = Math.ceil(Math.max(maxArLineW, maxEnLineW) / 2) + backdropPadHalf;
  const boxLeft = safeFrame.centerX - halfSpan;
  const boxRight = safeFrame.centerX + halfSpan;
  const boxTop = stackTop;
  const boxBottom = stackTop + totalStackHeight;

  const violations: string[] = [];
  if (boxLeft < safeFrame.left - 2) violations.push(`left-overflow(${boxLeft}<${safeFrame.left})`);
  if (boxRight > safeFrame.right + 2) violations.push(`right-tiktok-rail-overflow(${boxRight}>${safeFrame.right})`);
  if (boxTop < safeFrame.top - 2) violations.push(`top-tiktok-bar-overflow(${boxTop}<${safeFrame.top})`);
  if (boxBottom > safeFrame.bottom + 2) violations.push(`bottom-tiktok-caption-overflow(${boxBottom}>${safeFrame.bottom})`);

  return {
    displayArabic,
    displayEnglish,
    showAyahNumber,
    arSize,
    enSize,
    arLines,
    arLineScaleX,
    enLines,
    arStep,
    enStep,
    gap,
    groupHeight,
    totalStackHeight,
    stackTop,
    top,
    centerX: safeFrame.centerX,
    contentWidth,
    maxArabicWidth,
    maxEnglishWidth,
    fitsScreen: groupHeight <= maxGroupHeight && violations.length === 0,
    refSize,
    refBlockHeight,
    safeFrame,
    bounds: {
      left: boxLeft,
      right: boxRight,
      top: boxTop,
      bottom: boxBottom,
      withinTikTokSafeZone: violations.length === 0,
      violations,
    },
    arabicUnwrappedWidthPx: Math.round(singleLineWidthAtBase),
  };
}
