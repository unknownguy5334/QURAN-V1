import {
  arabicTokenMatchCost,
  canonicalArabicSkeleton,
  normalizeArabicToken,
  type QuranAyahSegment,
  type QuranIndex,
  type QuranVerse,
  type RecitedWord,
  type WordTimingHint,
} from './quran.js';
import { estimateArabicWidthPx, getTikTokSafeFrame } from './text-layout.js';
import { arabicAcousticDurationWeight } from './gemini.js';

const DEFAULT_SAFE_ARABIC_MAX_PX = Math.round(getTikTokSafeFrame(1080, 1920).maxContentWidth * 1.12);

export interface PhraseRange {
  startIdx: number; // 0-based index within the recited slice
  endIdx: number;   // inclusive 0-based index within the recited slice
}

export interface PhraseTranslationAlignmentRequest {
  id: string;
  surah: number;
  ayah: number;
  canonicalArabic: string;
  canonicalEnglish: string;
  isPartial: boolean;
  phrases: Array<{ id: string; arabic: string; verseWordStart: number; verseWordEnd: number }>;
}

export interface PhraseTranslationTokenRange {
  startToken: number;
  endToken: number;
  confidence: number;
}

export interface PhraseTranslationAlignmentResult {
  id: string;
  ranges: PhraseTranslationTokenRange[];
}

export type PhraseTranslationAligner = (
  requests: PhraseTranslationAlignmentRequest[],
) => Promise<PhraseTranslationAlignmentResult[]>;

const WAQF_MARK_RE = /[\u06D6\u06D7\u06D8\u06DA\u06DB]/;

const TANWIN_MARK_RE = /[\u064B\u064C\u064D\u0656\u0657\u065E\u08F0\u08F1\u08F2]/;

const ARABIC_BINDERS = new Set([
  // Prepositions & particles governing the immediately following word
  'في', 'من', 'الي', 'علي', 'عن', 'ب', 'ل', 'حتي', 'منذ', 'كي', 'لكي', 'مع', 'عند', 'بين',
  'دون', 'سوي', 'فوق', 'تحت', 'امام', 'خلف', 'وراء', 'حول', 'قبل', 'بعد', 'لدن', 'لدي',
  // Negations, conjunctions, particles, conditionals, interrogatives
  'ما', 'لا', 'لم', 'لن', 'ان', 'قد', 'لقد', 'سوف', 'كلا', 'بلي', 'نعم', 'الا',
  'فلا', 'ولا', 'ولم', 'ولن', 'فان', 'وان', 'فما', 'فمن', 'فقد', 'فهل', 'فكيف', 'فاني',
  'او', 'ام', 'اذا', 'اذ', 'هل', 'كيف', 'اين', 'متي', 'كم', 'اي', 'ايا',
  // Copulas, pronouns, & relative pronouns governing predicate/preposition
  'كان', 'كانت', 'كانوا', 'ليس', 'ليست', 'عسي', 'يكاد', 'كاد',
  'هو', 'هي', 'هم', 'هما', 'هن', 'انت', 'انتم', 'انتن', 'انا', 'نحن',
  'الذي', 'التي', 'الذين', 'اللائي', 'اللاتي',
  // Construct heads (Idafa / possessors / descriptors governing the next noun)
  'ذو', 'ذي', 'ذوي', 'ذوو', 'ذات', 'ذوات', 'ذاتا',
  'اولي', 'اولو', 'اولوا', 'اولات',
  'بعض', 'كل', 'جميع', 'غير', 'مثل', 'اهل', 'بني', 'بنو', 'اصحاب', 'اولياء', 'مكن',
  'رب', 'سبيل', 'يوم', 'فاطر', 'جاعل', 'خالق', 'مالك', 'عالم', 'شديد', 'سريع', 'واسع',
  'نعمت', 'رحمت', 'ايات', 'ايت',
]);

function isArabicBinderToken(value: string): boolean {
  const normalized = normalizeArabicToken(value);
  if (ARABIC_BINDERS.has(normalized)) return true;
  // A preposition attached to a pronoun can complete the phrase by itself
  // (e.g. لَكُمْ = “for you”). Do not strip its prefix and mistake كُمْ for
  // the interrogative binder كَمْ.
  if (/^[وف]?[لبك](?:هم|كم|ها|هن|هما|نا|ه|كن|كما|ك)$/.test(normalized)) return false;
  // Attached Arabic prepositions/conjunctions must not hide a construct head:
  // بِآيَاتِ ٱللَّهِ, لِنِعْمَةِ اللَّهِ, وَرَحْمَةِ اللَّهِ, etc.
  const stem = normalized.replace(/^(?:و|ف|ب|ك|ل)/, '');
  return stem !== normalized && ARABIC_BINDERS.has(stem);
}

const ARABIC_PREPOSITIONS = new Set([
  'في', 'من', 'الي', 'علي', 'عن', 'مع', 'عند', 'بين', 'بعد', 'قبل', 'دون', 'فوق', 'تحت',
]);

const ARABIC_POST_MODIFIERS = new Set([
  'غير', 'سوي', 'مثل', 'اجمعين', 'اجمعون', 'كله', 'كلها', 'كلهم', 'وحده', 'تعالي', 'سبحانه',
]);

const ARABIC_CLAUSE_STARTERS = new Set([
  'قل', 'قال', 'قالوا', 'فقل', 'فقال', 'فقالوا', 'وقال', 'وقالوا',
  'اذا', 'اذ', 'ان', 'اما', 'لولا', 'لعلكم', 'لعلهم',
  'كذلك', 'اولئك', 'فاولئك', 'حتي', 'الا', 'انما', 'فان', 'وان', 'ومن', 'وما',
  'فلا', 'ولا', 'فقد', 'فاني', 'فانا', 'فانه', 'فانهم', 'فما', 'فمن', 'فاذا', 'فلما',
  'ولقد', 'ولو', 'وهو', 'وهم', 'وهي', 'الذي', 'الذين', 'التي', 'بما', 'ثم',
  'كيف', 'فكيف', 'وكيف', 'اين', 'اني', 'متي', 'ماذا',
  'فانظروا', 'فاتقوا', 'فانبتنا', 'انبتنا', 'ليذيقهم', 'ظل', 'ام', 'غرفا', 'تجري', 'جنات', 'خالدين',
]);

const ARABIC_INTERROGATIVE_STARTERS = new Set(['كيف', 'فكيف', 'وكيف', 'اين', 'اني', 'متي', 'ماذا']);

// Prepositional-pronoun complements that tightly complete an immediately preceding verb.
const VERB_PREP_COMPLEMENT_RE = /^(?:في|ب|علي|الي|عن)(?:ها|ه|هم|همو|هن|هما|كم|كما|كن|نا|ي|ك)$/;
const PREP_PRONOUN_COMPLEMENT_RE = /^(?:في|ب|ل|علي|الي|عن|من|مع)(?:ها|ه|هم|همو|هن|هما|كم|كما|كن|نا|ي|ك)$/;
const DATIVE_PRONOUN_RE = /^ل(?:ها|ه|هم|همو|هن|هما|كم|كما|كن|نا|ك)$/;
const PARTITIVE_PRONOUN_RE = /^(?:من|عن)(?:ها|ه|هم|همو|هن|هما|كم|كما|كن|نا)$/;
// Spatial/temporal adverbial pronoun modifiers (e.g., فَوۡقَهُمۡ = "above them", تَحۡتَهُمۡ, بَيۡنَهُمۡ).
const SPATIAL_PRONOUN_MODIFIER_RE = /^(?:فوق|تحت|بين|حول|امام|خلف|وراء|عند|لدن|دون|قبل|بعد)(?:ها|ه|هم|همو|هن|هما|كم|كما|كن|نا|ك)$/;

const NON_VERB_NA_ENDING_RE = /^(?:ربنا|اهلنا|اباؤنا|ابناؤنا|اموالنا|انفسنا|ايدينا|اعيننا|قلوبنا|الينا|علينا|لدينا|بيننا|منها|منه|فينا|بنا|لنا|معنا|عنها|انه|انها|اننا|انا|كلنا|كلا|حيثما|اينما)$/;

function stripDiacriticsOnly(token: string): string {
  return token.normalize('NFKC').replace(/[\u064B-\u065F\u0670\u06D6-\u06ED\u08D3-\u08FF\u06DE\u06E9]/g, '');
}

function isConjunctionPrefixedToken(rawToken: string, normToken: string): boolean {
  if (normToken.length < 4) return false;
  if (!(normToken.startsWith('و') || normToken.startsWith('ف'))) return false;
  const bare = stripDiacriticsOnly(rawToken);
  // In Uthmani script, definite article al- uses Alif Wasla (ٱلـ), whereas hamza-initial stems (وَأَلۡقَيۡنَا, فَأَنۢبَتۡنَا) use أ/إ/آ.
  if (/^[وف]ٱل/.test(bare)) return false;
  if (/^[وف][أإآ]/.test(bare)) return true;
  if (/^[وف]ال/.test(normToken)) {
    return /(?:نا|تم|وا|هم|ها|كم|ه)$/.test(normToken)
      && !/^[وف]ال(?:رحمن|رحيم|سميع|عليم|عزيز|حكيم|كريم|متقين|كافرين|مؤمنين|مسلمين|صالحين|ظالمين|ارض|سماء|سماوات|ليل|نهار|بحر|ناس)$/.test(normToken);
  }
  return true;
}

function isUncomplementedSubjectVerb(rawToken: string): boolean {
  if (TANWIN_MARK_RE.test(rawToken)) return false;
  const norm = normalizeArabicToken(rawToken);
  if (norm.length < 4 || NON_VERB_NA_ENDING_RE.test(norm) || isArabicBinderToken(rawToken)) return false;
  // Already carries an attached pronominal object suffix (-nāhā, -nāhu, -nāhum, -nākum, -ūhu, etc.).
  if (/(?:ناها|ناه|ناهم|ناكم|ني|وهم|وها|وه|هم|كم|ها)$/.test(norm)) return false;
  if (/(?:نا|وا|تم)$/.test(norm)) return true;
  // 3fs past verb ending in explicit sukun-tā (e.g., كَذَّبَتۡ)
  if (/ت$/.test(norm) && /[ْۡ]$/.test(rawToken)) return true;
  return false;
}

function isUncomplementedFiniteImperfectVerb(rawToken: string): boolean {
  if (TANWIN_MARK_RE.test(rawToken) || isArabicBinderToken(rawToken)) return false;
  const clean = rawToken.normalize('NFKC').replace(/[\u06D6-\u06ED\u06DE\u06E9]/g, '').trim();
  const bare = stripDiacriticsOnly(clean);
  const norm = normalizeArabicToken(clean);
  if (norm.length < 4 || NON_VERB_NA_ENDING_RE.test(norm) || SPATIAL_PRONOUN_MODIFIER_RE.test(norm)) return false;
  if (/^(?:[وف]?(?:ٱل|ال|[بلك]))/.test(bare)) return false;
  if (/(?:ة|ون|ين|ان|ناها|ناه|ناهم|ناكم|ني|وهم|وها|وه|هم|كم|ها|نا|وا|تم)$/.test(norm)) return false;
  // Imperfect verb with explicit active vocalization prefix (يَ/تَ/نَ/أَ/يُ/تُ/نُ/أُ), allowing vocalized وَ/فَ prefix.
  if (!/^(?:[وف][\u064E\u064F\u0650\u0652]?)?(?:[يتن]|أ)[\u064E\u064F]/.test(clean)) return false;
  return /[\u064F\u0652\u06E1]$/.test(clean);
}

function isImmediateNominalArgument(rawToken: string): boolean {
  const norm = normalizeArabicToken(rawToken);
  if (!norm || ARABIC_CLAUSE_STARTERS.has(norm) || isArabicBinderToken(rawToken) || isConjunctionPrefixedToken(rawToken, norm)) {
    return false;
  }
  const bare = stripDiacriticsOnly(rawToken);
  if (/^(?:ٱل|ال)/.test(bare)) return true;
  if (TANWIN_MARK_RE.test(rawToken)) return true;
  return /(?:هم|همو|هن|هما|كم|كما|كن|ها|ه|نا|ي)$/.test(norm);
}

function isUncomplementedVerbForPrep(rawToken: string): boolean {
  if (isUncomplementedSubjectVerb(rawToken) || isUncomplementedFiniteImperfectVerb(rawToken)) {
    return true;
  }
  if (TANWIN_MARK_RE.test(rawToken) || isArabicBinderToken(rawToken)) return false;
  const clean = rawToken.normalize('NFKC').replace(/[\u06D6-\u06ED\u06DE\u06E9]/g, '').trim();
  const bare = stripDiacriticsOnly(clean);
  const norm = normalizeArabicToken(clean);
  if (norm.length < 4 || NON_VERB_NA_ENDING_RE.test(norm) || SPATIAL_PRONOUN_MODIFIER_RE.test(norm)) return false;
  // Definite nouns/adjectives never behave as uncomplemented finite verbs.
  if (/^(?:[وف]?(?:ٱل|ال|[بلك]))/.test(bare)) return false;
  // 2ms/1s past verbs with explicit vocalized tā ending (e.g., أَنۡعَمۡتَ, ءَامَنتُ)
  if (/ت[\u064E\u064F]$/.test(clean) && !/(?:ٱل|ال)/.test(bare)) return true;
  // Plural imperfect verbs with explicit vocalized prefix ending in -ūna (e.g., تَظَٰهَرُونَ, يَسۡتَفۡتِحُونَ, وَيَكۡفُرُونَ)
  if (/^(?:[وف][\u064E\u064F\u0650\u0652]?)?(?:[يتن]|أ)[\u064E\u064F]/.test(clean) && /ونَ?$/.test(clean) && !/[\u064B\u064C\u064D]/.test(clean)) return true;
  return false;
}

function isVerbPrepositionalComplement(nextRawToken: string, verbRawToken: string): boolean {
  const nextNorm = normalizeArabicToken(nextRawToken);
  if (VERB_PREP_COMPLEMENT_RE.test(nextNorm)) return true;
  const verbNorm = normalizeArabicToken(verbRawToken);
  // First-person plural transitive verbs ("We ...ed": أَلۡقَيۡنَا, جَعَلۡنَا, etc.) also govern لَكُمۡ / لَهُمۡ / لَهُۥ / لَهَا.
  if (/نا$/.test(verbNorm) && /^ل(?:ها|ه|هم|همو|هن|هما|كم|كما|كن|نا|ك)$/.test(nextNorm)) {
    return true;
  }
  // Finite verbs directly governing prepositions/pronoun complements (e.g., نُؤۡمِنُ بِمَآ, يَسۡتَفۡتِحُونَ عَلَى, فَكُلُواْ مِنۡهَا, وَأُشۡرِبُواْ فِي).
  if (isUncomplementedVerbForPrep(verbRawToken)) {
    if (/^(?:بما|علي|الي|في|من|عن|منها|منه|منهم|منكم|فيها|فيه|فيهم|فيكم|عليها|عليه|عليهم|عليكم|اليها|اليه|اليهم|اليكم|عنها|عنه|عنهم|عنكم|بها|به|بهم|بكم)$/.test(nextNorm)) {
      return true;
    }
  }
  return false;
}

export function getDisplayArabicWords(arabicText: string): string[] {
  return arabicText
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => {
      const cleaned = word.replace(/[\u06DE\u06E9]/g, '').trim();
      return cleaned || word;
    });
}

export function countArabicBaseChars(text: string): number {
  return text
    .normalize('NFKC')
    .replace(/[\u064B-\u065F\u0670\u06D6-\u06ED\u08D3-\u08FF\u06DE\u06E9]/g, '')
    .replace(/[ـ]/g, '')
    .trim().length;
}

function hasCleanTimingSplitBoundary(arabicWords: string[]): boolean {
  const n = arabicWords.length;
  for (let k = 1; k <= n - 3; k++) {
    const cur = arabicWords[k];
    const next = arabicWords[k + 1];
    const curNorm = normalizeArabicToken(cur);
    const nextNorm = normalizeArabicToken(next);
    if (WAQF_MARK_RE.test(cur)) return true;
    // Noun/participle with tanwin followed by a 3+ word dative nominal clause (e.g. بَاسِقَٰتٖ | لَّهَا طَلۡعٞ نَّضِيدٞ).
    if (TANWIN_MARK_RE.test(cur) && DATIVE_PRONOUN_RE.test(nextNorm) && n - (k + 1) >= 3) {
      return true;
    }
    // Completed object-bearing clause followed by a conjunction + new verb/clause.
    if (
      /(?:ناها|ناه|ناهم|ناكم|نها|نهم|نكم)$/.test(curNorm)
      && !isArabicBinderToken(cur)
      && isConjunctionPrefixedToken(next, nextNorm)
      && n - (k + 1) >= 2
    ) {
      return true;
    }
  }
  return false;
}

export function shouldSplitAyahPhrase(
  arabicWords: string[],
  englishText: string,
  durationSec?: number,
  pauseAfterIndices?: Set<number>,
  maxArabicWidthPx = DEFAULT_SAFE_ARABIC_MAX_PX,
  arabicFontSizePx = 54,
): boolean {
  if (arabicWords.length <= 1) return false;
  if (pauseAfterIndices && pauseAfterIndices.size > 0) return true;
  const text = arabicWords.join(' ');
  const baseChars = countArabicBaseChars(text);
  const englishWords = englishText.trim().split(/\s+/).filter(Boolean).length;
  // Split if there is an interior Quranic stop mark separating >= 2 words on each side.
  let hasInteriorWaqf = false;
  for (let i = 1; i < arabicWords.length - 2; i++) {
    if (WAQF_MARK_RE.test(arabicWords[i])) {
      hasInteriorWaqf = true;
      return true;
    }
  }
  const safeMaxPx = Math.max(480, maxArabicWidthPx);
  // If too wide to render comfortably on ONE line inside target safe bounds at the locked font size, split into consecutive 1-line phrases.
  if (arabicWords.length >= 2 && estimateArabicWidthPx(text, arabicFontSizePx) > safeMaxPx) {
    return true;
  }
  // Keep compact 4-word single-breath single-line Ayahs together (avoid unbalanced 2-word flash captions like 36:59).
  if (arabicWords.length <= 4 && !hasInteriorWaqf && baseChars <= 34 && englishWords <= 16) {
    return false;
  }
  // Long-duration (>= 5.0s) medium clauses with a high-confidence syntactic modifier/clause break split cleanly.
  if (
    durationSec !== undefined
    && durationSec >= 5.0
    && arabicWords.length >= 5
    && englishWords >= 7
    && hasCleanTimingSplitBoundary(arabicWords)
  ) {
    return true;
  }
  if (arabicWords.length <= 6 && baseChars <= 36 && englishWords <= 13) return false;
  if (arabicWords.length <= 7 && baseChars <= 32 && englishWords <= 11) return false;
  return true;
}

const ARABIC_DEMONSTRATIVES = new Set(['هذا', 'هذه', 'ذلك', 'تلك', 'اولئك', 'هاؤلاء', 'هؤلاء']);

function boundaryScore(
  arabicWords: string[],
  k: number,
  pauseAfterIndices?: Set<number>,
): number {
  let score = -54; // Explicit split cost so cohesive 3-6 word one-line clauses stay unified.
  const current = arabicWords[k];
  const next = arabicWords[k + 1];
  const afterNext = arabicWords[k + 2];
  const currentNorm = normalizeArabicToken(current);
  const nextNorm = normalizeArabicToken(next);
  const nextBare = stripDiacriticsOnly(next);
  const afterNextBare = stripDiacriticsOnly(afterNext || '');
  const hasWaqf = WAQF_MARK_RE.test(current);
  const hasTanwin = TANWIN_MARK_RE.test(current);

  if (hasWaqf) score += 170;
  if (!hasWaqf && !hasTanwin && isArabicBinderToken(current)) {
    // Do not split across a preposition, particle, or construct-state head without a stop mark.
    return -190;
  }
  if (!hasWaqf && isUncomplementedSubjectVerb(current) && isVerbPrepositionalComplement(next, current)) {
    // Never detach a transitive/active verb (e.g., وَأَلۡقَيۡنَا, وَأَنۢبَتۡنَا, فَأَنۢبَتۡنَا) from its immediate prepositional complement (فِيهَا, بِهِۦ).
    return -175;
  }
  if (!hasWaqf && isUncomplementedFiniteImperfectVerb(current) && isImmediateNominalArgument(next)) {
    // Never separate a finite imperfect verb (e.g., وَتَشۡهَدُ) from its immediately following overt subject/object (أَرۡجُلُهُم).
    return -175;
  }
  if (!hasWaqf && SPATIAL_PRONOUN_MODIFIER_RE.test(nextNorm)) {
    // Keep spatial/temporal pronoun modifiers (e.g., فَوۡقَهُمۡ, تَحۡتَهُمۡ) attached to the head noun/clause they qualify.
    return -155;
  }
  if (!hasWaqf && hasTanwin && PARTITIVE_PRONOUN_RE.test(nextNorm)) {
    // Keep partitive/attributive prepositional pronouns bound to the preceding indefinite noun (e.g., مُّنذِرٞ مِّنۡهُمۡ).
    score -= 105;
  }
  if (!hasWaqf && ARABIC_DEMONSTRATIVES.has(currentNorm)) {
    // Keep demonstrative subjects attached to their predicate ("هَٰذَا شَيۡءٌ عَجِيبٌ").
    score -= 72;
  }
  if (!hasWaqf && ARABIC_POST_MODIFIERS.has(nextNorm)) {
    // Keep immediate adjectival qualifiers ("غير الله", "كله", "مثل...") attached to their noun.
    score -= 150;
  }
  if (!hasWaqf && ARABIC_PREPOSITIONS.has(nextNorm) && afterNext && (k + 2 === arabicWords.length - 1 || WAQF_MARK_RE.test(afterNext))) {
    // Avoid stranding a 2-word prepositional qualifier (e.g., "من قبلكۚ") on its own screen.
    score -= 115;
  }
  if (!hasWaqf && currentNorm.startsWith('ال') && nextNorm.startsWith('وال') && nextNorm.length >= 5) {
    // Keep tight paired nouns ("السماوات والارض", "الليل والنهار") together.
    score -= 42;
  }

  if (!hasWaqf && !hasTanwin && /(?:هم|كم|ها|ني|نا|ه)$/.test(currentNorm) && TANWIN_MARK_RE.test(next) && !ARABIC_CLAUSE_STARTERS.has(nextNorm)) {
    // Keep transitive verb + pronominal object (e.g., "جَآءَهُم") joined to its immediate indefinite subject ("مُّنذِرٞ").
    score -= 130;
  }

  if (pauseAfterIndices?.has(k)) score += 65;
  if (!hasWaqf && nextNorm === 'ان' && !ARABIC_BINDERS.has(currentNorm)) {
    // Prefer starting a new subtitle on complementizer "أَن / إِنَّ" after a preceding verb (e.g., "بَلۡ عَجِبُوٓاْ | أَن جَآءَهُم...").
    score += 88;
  } else if (ARABIC_INTERROGATIVE_STARTERS.has(nextNorm)) {
    score += 46;
  } else if (ARABIC_CLAUSE_STARTERS.has(nextNorm)) {
    score += 32;
  } else if (
    !hasWaqf
    && /(?:ناها|ناه|ناهم|ناكم|نها|نهم|نكم)$/.test(currentNorm)
    && !/^(?:ان|من|عن|بين|فوق|تحت|دون|عند|لدن|لكن)/.test(currentNorm)
    && !isArabicBinderToken(current)
    && isConjunctionPrefixedToken(next, nextNorm)
  ) {
    // Strong clause boundary when an object-bearing verb finishes a clause and a new conjunctive verb begins (e.g., مَدَدۡنَٰهَا | وَأَلۡقَيۡنَا).
    score += 58;
  } else if (
    !hasWaqf
    && hasTanwin
    && DATIVE_PRONOUN_RE.test(nextNorm)
    && arabicWords.length - (k + 1) >= 3
  ) {
    // Allow splitting a descriptive dative nominal clause after a tanwin noun (e.g., بَاسِقَٰتٖ | لَّهَا طَلۡعٞ نَّضِيدٞ).
    score += 42;
  } else if (
    !hasWaqf
    && PREP_PRONOUN_COMPLEMENT_RE.test(currentNorm)
    && ARABIC_PREPOSITIONS.has(nextNorm)
    && arabicWords.length - (k + 1) >= 4
  ) {
    // After a verb+prepositional pronoun completes, a 4+ word prepositional phrase (e.g., وَأَنۢبَتۡنَا فِيهَا | مِن كُلِّ زَوۡجِۭ بَهِيجٖ) splits cleanly.
    score += 46;
  } else if (
    !hasWaqf
    && hasTanwin
    && k + 2 === arabicWords.length - 1
    && nextNorm.startsWith('و')
    && !/^[وف]ٱل/.test(nextBare)
    && !/^[وف]ال/.test(nextNorm)
    && /^ٱل|^ال/.test(afterNextBare)
  ) {
    // Split a 2-word coordinated construct tail after a completed tanwin clause (e.g., فَأَنۢبَتۡنَا بِهِۦ جَنَّـٰتٖ | وَحَبَّ ٱلۡحَصِيدِ).
    score += 40;
  } else if (
    !hasWaqf
    && /^[وف][أإآ]/.test(nextBare)
    && afterNext
    && isUncomplementedSubjectVerb(next)
    && isVerbPrepositionalComplement(afterNext, next)
  ) {
    // New self-contained conjunctive verb + prepositional-pronoun clause (e.g., وَأَنۢبَتۡنَا فِيهَا, فَأَنۢبَتۡنَا بِهِۦ, وَأَحۡيَيۡنَا بِهِۦ).
    score += 36;
  } else if (isConjunctionPrefixedToken(next, nextNorm)) {
    score += 6;
  }
  return score;
}

export function chunkArabicPhraseIndices(
  arabicWords: string[],
  pauseAfterIndices?: Set<number>,
  forceSplit = false,
  maxArabicWidthPx = DEFAULT_SAFE_ARABIC_MAX_PX,
  arabicFontSizePx = 54,
): PhraseRange[] {
  const n = arabicWords.length;
  if (n <= 0) return [];
  if (n === 1) return [{ startIdx: 0, endIdx: 0 }];
  if (n <= 6 && !forceSplit && !pauseAfterIndices?.size) {
    const hasInteriorWaqf = arabicWords.slice(1, -2).some((w) => WAQF_MARK_RE.test(w));
    if (!hasInteriorWaqf) return [{ startIdx: 0, endIdx: n - 1 }];
  }

  const safeMaxPx = Math.max(480, maxArabicWidthPx);
  const dp = new Float64Array(n + 1).fill(-1e9);
  const prev = new Int32Array(n + 1).fill(-1);
  dp[0] = 0;

  for (let end = 1; end <= n; end++) {
    const minLen = n < 2 ? 1 : 2;
    const maxLen = Math.min(7, end);
    for (let len = minLen; len <= maxLen; len++) {
      const start = end - len;
      if (dp[start] < -1e8) continue;
      // Avoid leaving a 1-word prefix when n >= 2.
      if (start === 1 && n >= 3) continue;

      const sliceText = arabicWords.slice(start, end).join(' ');
      const baseChars = countArabicBaseChars(sliceText);
      const widthAt60 = estimateArabicWidthPx(sliceText, Math.max(60, arabicFontSizePx));
      const widthAtTarget = estimateArabicWidthPx(sliceText, arabicFontSizePx);

      let spanScore = 0;
      if (len === 4) spanScore += 50;
      else if (len === 3 || len === 5) spanScore += 46;
      else if (len === 6 && baseChars <= 34) spanScore += 60;
      else if (len === 6) spanScore += 18;
      else if (len === 2) spanScore += 22;
      else if (len === 7 && baseChars <= 28 && widthAt60 <= safeMaxPx) spanScore += 40;
      else if (len === 7) spanScore -= 38;
      else spanScore -= 140;

      if (baseChars > 34) spanScore -= (baseChars - 34) * 5.0;
      if (baseChars > 42) spanScore -= 45;
      // Only penalize phrases that overflow safe width at the locked font size; do not reward every
      // split chunk with a positive bonus (which otherwise offsets the -54 split cost and cuts 6-word clauses in half).
      if (widthAtTarget > safeMaxPx) spanScore -= (widthAtTarget - safeMaxPx) * 1.15;

      const splitBonus = start > 0 ? boundaryScore(arabicWords, start - 1, pauseAfterIndices) : 0;
      const total = dp[start] + spanScore + splitBonus;
      if (total > dp[end]) {
        dp[end] = total;
        prev[end] = start;
      }
    }
  }

  // If a short Ayah was explicitly marked for splitting because its English
  // subtitle would be too long, choose the safest balanced internal boundary
  // instead of letting the DP collapse it back into one oversized caption.
  if (forceSplit && n <= 6 && prev[n] === 0) {
    let bestIndex = -1;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (let k = 1; k <= n - 3; k++) {
      const score = boundaryScore(arabicWords, k, pauseAfterIndices) - Math.abs((k + 1) - n / 2) * 5;
      if (score > bestScore) { bestScore = score; bestIndex = k; }
    }
    if (bestIndex >= 1 && bestScore > -150) {
      return [
        { startIdx: 0, endIdx: bestIndex },
        { startIdx: bestIndex + 1, endIdx: n - 1 },
      ];
    }
  }

  // Fallback if strict minLen couldn't reach n (e.g. edge cases)
  if (prev[n] === -1) {
    const ranges: PhraseRange[] = [];
    for (let i = 0; i < n; i += 4) {
      let endIdx = Math.min(n - 1, i + 3);
      if (n - 1 - endIdx === 1) endIdx = n - 1;
      ranges.push({ startIdx: i, endIdx });
      if (endIdx === n - 1) break;
    }
    return ranges;
  }

  const result: PhraseRange[] = [];
  let cursor = n;
  while (cursor > 0) {
    const start = prev[cursor];
    result.push({ startIdx: start, endIdx: cursor - 1 });
    cursor = start;
  }
  return result.reverse();
}

function splitKeepingBrackets(text: string, splitRe: RegExp): string[] {
  const parts: string[] = [];
  let bracketDepth = 0;
  let lastSplit = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '˹') bracketDepth++;
    else if (ch === '˺') bracketDepth = Math.max(0, bracketDepth - 1);
    if (bracketDepth === 0) {
      const rest = text.slice(i);
      const m = rest.match(splitRe);
      if (m && m.index === 0) {
        const endPos = i + m[0].length;
        const piece = text.slice(lastSplit, endPos).trim();
        if (piece) parts.push(piece);
        lastSplit = endPos;
        i = endPos - 1;
      }
    }
  }
  const tail = text.slice(lastSplit).trim();
  if (tail) parts.push(tail);
  const merged: string[] = [];
  for (const part of parts) {
    const isStandaloneClarifierSuffix = /^˹[^˺]+˺[.!?;:,”"'’]*$/.test(part)
      && merged.length > 0
      && !/[.!?][”"'’]*$/.test(merged[merged.length - 1]);
    if (merged.length > 0 && !/[A-Za-z0-9]/.test(part)) {
      merged[merged.length - 1] = `${merged[merged.length - 1]}${part}`;
    } else if (isStandaloneClarifierSuffix) {
      merged[merged.length - 1] = `${merged[merged.length - 1]} ${part}`;
    } else {
      merged.push(part);
    }
  }
  return merged.length ? merged : [text.trim()];
}

function splitLongEnglishUnit(
  unit: string,
  preferredRange?: [number, number],
  allowMidpoint = true,
): string[] {
  const words = unit.split(/\s+/).filter(Boolean);
  if (words.length <= 5) return [unit];

  // Tier 1: major clause conjunctions, subordinators, and locatives before prepositional splits.
  const tier1Connectors = new Set(['and', 'but', 'or', 'so', 'then', 'that', 'when', 'who', 'which', 'where', 'while', 'because', 'as', 'if', 'until', 'before', 'after', 'above', 'below', 'beneath', 'upon']);
  const tier2Connectors = new Set(['to', 'of', 'for', 'in', 'with', 'from', 'by', 'about', 'into', 'against', 'among', 'than', 'at']);
  let bracketDepth = 0;
  const tier1Candidates: number[] = [];
  const tier2Candidates: number[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    for (const ch of w) {
      if (ch === '˹') bracketDepth++;
      else if (ch === '˺') bracketDepth = Math.max(0, bracketDepth - 1);
    }
    const clean = w.toLowerCase().replace(/^[^a-z]+|[^a-z]+$/g, '');
    if (bracketDepth === 0 && i >= 2 && i <= words.length - 2) {
      const prevClean = (words[i - 1] || '').toLowerCase().replace(/^[^a-z]+|[^a-z]+$/g, '');
      const prev2Clean = (words[i - 2] || '').toLowerCase().replace(/^[^a-z]+|[^a-z]+$/g, '');
      const afterPrepPronoun = ['it', 'them', 'him', 'her', 'you', 'us'].includes(prevClean)
        && ['in', 'on', 'upon', 'for', 'to', 'from', 'with', 'by'].includes(prev2Clean);
      if (tier1Connectors.has(clean)) tier1Candidates.push(i);
      else if (afterPrepPronoun && ['every', 'each', 'all', 'any', 'some', 'no'].includes(clean)) tier1Candidates.push(i);
      else if (tier2Connectors.has(clean)) tier2Candidates.push(i);
    }
  }
  const adjustConnectorSplit = (idx: number): number => {
    const connector = words[idx]?.toLowerCase().replace(/^[^a-z]+|[^a-z]+$/g, '');
    const previousRaw = words[idx - 1] || '';
    const previous = previousRaw.toLowerCase().replace(/^[^a-z]+|[^a-z]+$/g, '');
    // Keep English preposition + relative-clause pairs together on the following Arabic phrase
    // (e.g., "Gardens | under which rivers flow").
    if (
      (connector === 'which' || connector === 'whom' || connector === 'whose')
      && ['under', 'beneath', 'above', 'below', 'over', 'through', 'among', 'between', 'from', 'to', 'with', 'for'].includes(previous)
      && idx - 1 >= 1
    ) {
      return idx - 1;
    }
    // Keep a bracketed participle/clarifier preceding a prepositional phrase attached to it
    // (e.g., "and towering palm trees | ˹loaded˺ with clustered fruit,").
    if (
      /^˹[^˺]+˺$/.test(previousRaw)
      && tier2Connectors.has(connector)
      && idx - 1 >= 2
    ) {
      return idx - 1;
    }
    return idx;
  };
  if (preferredRange) {
    const [lo, hi] = preferredRange;
    const inRange1 = tier1Candidates.filter((idx) => idx >= lo && idx <= hi);
    const inRange2 = tier2Candidates.filter((idx) => idx >= lo && idx <= hi);
    const preferred = inRange1.length ? inRange1 : inRange2;
    if (preferred.length) {
      const mid = (lo + hi) / 2;
      let best = preferred.reduce((a, b) => (Math.abs(b - mid) < Math.abs(a - mid) ? b : a), preferred[0]);
      best = adjustConnectorSplit(best);
      return [words.slice(0, best).join(' '), words.slice(best).join(' ')];
    }
  }
  const target = Math.floor(words.length / 2);
  let splitIdx = -1;
  const candidates = tier1Candidates.length ? tier1Candidates : tier2Candidates;
  if (candidates.length) {
    splitIdx = adjustConnectorSplit(
      candidates.reduce((best, cur) => (Math.abs(cur - target) < Math.abs(best - target) ? cur : best), candidates[0]),
    );
  } else if (allowMidpoint) {
    // Fallback: split near midpoint outside brackets at an ordinary word boundary.
    let depth = 0;
    let bestDist = Infinity;
    for (let i = 2; i <= words.length - 2; i++) {
      for (const ch of words[i - 1]) {
        if (ch === '˹') depth++;
        else if (ch === '˺') depth = Math.max(0, depth - 1);
      }
      if (depth === 0 && Math.abs(i - target) < bestDist) {
        bestDist = Math.abs(i - target);
        splitIdx = i;
      }
    }
  }
  if (splitIdx <= 0 || splitIdx >= words.length) return [unit];
  return [words.slice(0, splitIdx).join(' '), words.slice(splitIdx).join(' ')];
}

interface LexicalAnchor {
  id: string;
  arTokens: (normTokens: string[], skelTokens: string[]) => boolean;
  enPattern: RegExp;
}

const ARABIC_ENGLISH_ANCHORS: LexicalAnchor[] = [
  // Core verbs, attached objects, and predicates that must stay with their
  // corresponding English meaning. These supplement the broader vocabulary
  // anchors below and are intentionally conservative.
  { id: 'arrive', arTokens: (t) => t.some((w) => /(?:تاتي|ياتي|جاء|اتى)/.test(w)), enPattern: /\b(?:come|comes|came|arrive|arrives|arrived)\b/i },
  { id: 'saw', arTokens: (t) => t.some((w) => /(?:يروا|راوا|رايتم|رايت)/.test(w)), enPattern: /\b(?:see|sees|saw|seen)\b/i },
  { id: 'destroy', arTokens: (t) => t.some((w) => /(?:اهلك|هلك)/.test(w)), enPattern: /\bdestroy(?:ed|s|ing)?\b/i },
  { id: 'establish', arTokens: (t) => t.some((w) => /مكن/.test(w)), enPattern: /\b(?:establish(?:ed|es|ing)?|settled|made\s+them\s+firm)\b/i },
  { id: 'rain_sent', arTokens: (t) => t.some((w) => /ارسلنا/.test(w)) && t.some((w) => /سماء/.test(w)), enPattern: /\b(?:sent\s+down|sent)\s+(?:the\s+)?(?:abundant\s+)?rain\b/i },
  { id: 'rivers_flow', arTokens: (t) => t.some((w) => /انهار/.test(w)) && t.some((w) => /تجري/.test(w)), enPattern: /\brivers?\s+flow\b/i },
  { id: 'replace_peoples', arTokens: (t) => t.some((w) => /انشا/.test(w)) && t.some((w) => /قرنا/.test(w)), enPattern: /\breplac(?:e|ed|ing)\s+them\s+with\s+other\s+peoples?\b/i },
  { id: 'touch', arTokens: (t) => t.some((w) => /لمس/.test(w)), enPattern: /\btouch(?:ed)?\s+it\s+with\s+their\s+own\s+hands\b/i },
  { id: 'said', arTokens: (t) => t.some((w) => /^(?:(?:و|ف|ل)?(?:قل|قال|قالوا|قيل|يقول|تقول|نقول))$/.test(w)), enPattern: /\b(?:would\s+(?:still\s+)?have\s+said|said|says|saying)\b/i },
  { id: 'overtaken', arTokens: (t) => t.some((w) => /حاق/.test(w)), enPattern: /\b(?:were|was|are|is)\s+overtaken\b|\bovertook\b/i },
  { id: 'mocked', arTokens: (t) => t.some((w) => /سخر/.test(w)), enPattern: /\bmock(?:ed|s|ing)\b/i },
  { id: 'confused', arTokens: (t) => t.some((w) => /لبسنا|يلبسون/.test(w)), enPattern: /\bconfus(?:ed|ing|ion)\b/i },
  { id: 'guardian', arTokens: (t) => t.some((w) => /وليا/.test(w)), enPattern: /\bguardian\b/i },
  { id: 'originator', arTokens: (t) => t.some((w) => /فاطر/.test(w)), enPattern: /\boriginator\b/i },
  { id: 'provide_food', arTokens: (t) => t.some((w) => /يطعم/.test(w)), enPattern: /\bprovides?\s+for\s+all\b/i },
  { id: 'submit', arTokens: (t) => t.some((w) => /اسلم/.test(w)), enPattern: /\bsubmit\b/i },
  { id: 'commanded', arTokens: (t) => t.some((w) => /امرت/.test(w)), enPattern: /\bcommanded\b/i },
  { id: 'fear', arTokens: (t) => t.some((w) => /اخاف/.test(w)), enPattern: /\bfear\b/i },
  { id: 'disobey', arTokens: (t) => t.some((w) => /عصيت/.test(w)), enPattern: /\bdisobey\b/i },
  { id: 'allah', arTokens: (t) => t.some((w) => /^(?:و|ف|ب|ل)?(?:الله|لله)$/.test(w)), enPattern: /\b(?:allah|god)\b/i },
  { id: 'lord', arTokens: (t) => t.some((w) => /^(?:و|ف|ب|ل)?رب(?:نا|ك|كم|هم|همو|ي)?$/.test(w)), enPattern: /\blord\b/i },
  { id: 'heavens', arTokens: (t, s) => s.some((w) => /سمو[هت]$/.test(w)), enPattern: /\bheavens?\b/i },
  { id: 'sky', arTokens: (t) => t.some((w) => /سماء/.test(w)), enPattern: /\bsky\b/i },
  { id: 'above', arTokens: (t) => t.some((w) => /^فوق/.test(w)), enPattern: /\babove\b/i },
  { id: 'how', arTokens: (t) => t.some((w) => /^(?:و|ف)?كيف$/.test(w)), enPattern: /\bhow\b/i },
  { id: 'built', arTokens: (t) => t.some((w) => /بنينا|بنينها/.test(w)), enPattern: /\bbuilt\b/i },
  { id: 'adorned_stars', arTokens: (t, s) => s.some((w) => /زين/.test(w)), enPattern: /\badorned\b|˹with stars˺/i },
  { id: 'flawless', arTokens: (t) => t.some((w) => /فروج/.test(w)), enPattern: /\bflawless\b/i },
  { id: 'looked', arTokens: (t) => t.some((w) => /ينظر/.test(w)), enPattern: /\blooked\b/i },
  { id: 'astonished', arTokens: (t) => t.some((w) => /عجبوا/.test(w)), enPattern: /\bastonished\b/i },
  { id: 'warner', arTokens: (t) => t.some((w) => /منذر/.test(w)), enPattern: /\bwarner\b/i },
  { id: 'disbelievers', arTokens: (t) => t.some((w) => /كافرون|الكافرون/.test(w)), enPattern: /\bdisbelievers\b/i },
  { id: 'say_said', arTokens: (t) => t.some((w) => /^(?:(?:و|ف)?(?:قل|قال|قالوا|قيل|يقول|تقول|نقول))$/.test(w)), enPattern: /\b(?:say|says|said|saying)\b/i },
  { id: 'astonishing', arTokens: (t) => t.some((w) => /عجيب/.test(w)), enPattern: /\bastonishing\b/i },
  { id: 'earth', arTokens: (t) => t.some((w) => /ارض/.test(w)), enPattern: /\bearth\b/i },
  { id: 'angels', arTokens: (t, s) => s.some((w) => /مليك|ملك/.test(w)), enPattern: /\bangels?\b/i },
  { id: 'wings', arTokens: (t) => t.some((w) => /اجنح|جناح/.test(w)), enPattern: /\bwings?\b/i },
  { id: 'messengers', arTokens: (t) => t.some((w) => /رسل/.test(w)), enPattern: /\bmessengers?\b/i },
  { id: 'two', arTokens: (t) => t.some((w) => /مثني|اثن/.test(w)), enPattern: /\btwo\b/i },
  { id: 'three', arTokens: (t, s) => s.some((w) => /ثلث|ثلاث/.test(w)), enPattern: /\bthree\b/i },
  { id: 'four', arTokens: (t, s) => s.some((w) => /رباع|ربع/.test(w)), enPattern: /\bfour\b/i },
  { id: 'increase', arTokens: (t) => t.some((w) => /يزيد|زاد/.test(w)), enPattern: /\bincreas(?:e|es|ed|ing)\b/i },
  { id: 'creation', arTokens: (t) => t.some((w) => /خلق/.test(w)), enPattern: /\b(?:creat(?:ion|or|ed|es?|ing)|re-creation)\b/i },
  { id: 'will', arTokens: (t) => t.some((w) => /يشاء|شاء/.test(w)), enPattern: /\bwills?\b/i },
  { id: 'capable', arTokens: (t) => t.some((w) => /قدير/.test(w)), enPattern: /\bcapable\b/i },
  { id: 'mercy', arTokens: (t) => t.some((w) => /رحم/.test(w)), enPattern: /\bmercy\b/i },
  { id: 'people', arTokens: (t) => t.some((w) => /الناس|للناس/.test(w)), enPattern: /\b(?:people|humanity|mankind)\b/i },
  { id: 'withhold', arTokens: (t) => t.some((w) => /يمسك|ممسك/.test(w)), enPattern: /\bwithholds?\b/i },
  { id: 'release', arTokens: (t) => t.some((w) => /مرسل|ارسل/.test(w)), enPattern: /\brelease\b/i },
  { id: 'almighty', arTokens: (t) => t.some((w) => /عزيز/.test(w)), enPattern: /\balmighty\b/i },
  { id: 'wise', arTokens: (t) => t.some((w) => /حكيم/.test(w)), enPattern: /\ball-wise|wise\b/i },
  { id: 'remember', arTokens: (t) => t.some((w) => /اذكر/.test(w)), enPattern: /\bremember\b/i },
  { id: 'favour', arTokens: (t, s) => s.some((w) => /نعم[هت]/.test(w)), enPattern: /\bfavou?rs?\b/i },
  { id: 'other', arTokens: (t) => t.some((w) => /^غير$/.test(w)), enPattern: /\bother\b/i },
  { id: 'provide', arTokens: (t) => t.some((w) => /يرزق|رزق/.test(w)), enPattern: /\bprovid(?:e|es|ing|sion)\b/i },
  { id: 'deluded', arTokens: (t) => t.some((w) => /توفك|يوفك/.test(w)), enPattern: /\bdeluded\b/i },
  { id: 'reject', arTokens: (t) => t.some((w) => /يكذب|كذب/.test(w)), enPattern: /\breject(?:ed|s)?|den(?:y|ied)\b/i },
  { id: 'before', arTokens: (t) => t.some((w) => /قبل/.test(w)), enPattern: /\bbefore\b/i },
  { id: 'matters', arTokens: (t) => t.some((w) => /الامور|امر/.test(w)), enPattern: /\b(?:matters?|state)\b/i },
  { id: 'return', arTokens: (t) => t.some((w) => /ترجع|يرجع|رجع/.test(w)), enPattern: /\breturn(?:ed|s)?\b/i },
  { id: 'promise', arTokens: (t) => t.some((w) => /وعد/.test(w)), enPattern: /\bpromise\b/i },
  { id: 'true', arTokens: (t) => t.some((w) => /^حق/.test(w)), enPattern: /\btrue\b/i },
  { id: 'life', arTokens: (t, s) => s.some((w) => /حي[هوت]|حيو/.test(w)), enPattern: /\blife\b/i },
  { id: 'world', arTokens: (t) => t.some((w) => /دنيا/.test(w)), enPattern: /\bworld\b/i },
  { id: 'deceive', arTokens: (t) => t.some((w) => /تغرن|يغرن|غرور/.test(w)), enPattern: /\bdeceiv(?:e|ed|er)\b/i },
  { id: 'satan', arTokens: (t) => t.some((w) => /شيطان|غرور/.test(w)), enPattern: /\b(?:devil|satan|deceiver)\b/i },
  { id: 'night', arTokens: (t) => t.some((w) => /ليل/.test(w)), enPattern: /\bnight\b/i },
  { id: 'day', arTokens: (t) => t.some((w) => /نهار|يوم/.test(w)), enPattern: /\bday(?:time)?\b/i },
  { id: 'sea', arTokens: (t) => t.some((w) => /بحر/.test(w)), enPattern: /\bseas?\b/i },
  { id: 'land', arTokens: (t) => t.some((w) => /^بر$/.test(w) || /البر/.test(w)), enPattern: /\bland\b/i },
  { id: 'water', arTokens: (t) => t.some((w) => /ماء/.test(w)), enPattern: /\b(?:water|rain)\b/i },
  { id: 'fire', arTokens: (t) => t.some((w) => /نار|جهنم/.test(w)), enPattern: /\b(?:fire|hell)\b/i },
  { id: 'paradise', arTokens: (t) => t.some((w) => /جنات|جنه/.test(w)), enPattern: /\bparadise\b/i },
  { id: 'gardens', arTokens: (t, s) => s.some((w) => /^جنت$|^فانبتنا$|^انبت/.test(w)) || t.some((w) => /جنت|حدائق/.test(w)), enPattern: /\bgardens?\b/i },
  { id: 'grains', arTokens: (t) => t.some((w) => /حب|حصيد/.test(w)), enPattern: /\b(?:grains?|harvest)\b/i },
  { id: 'blessed', arTokens: (t) => t.some((w) => /مبرك/.test(w)), enPattern: /\bblessed\b/i },
  { id: 'incapable', arTokens: (t) => t.some((w) => /عيينا/.test(w)), enPattern: /\bincapable\b/i },
  { id: 'doubt', arTokens: (t) => t.some((w) => /^لبس$|ريب|شك/.test(w)), enPattern: /\bdoubt\b/i },
  { id: 'new_recreation', arTokens: (t) => t.some((w) => /جديد/.test(w)), enPattern: /\bre-?creation\b|\bnew\b/i },
  { id: 'among_themselves', arTokens: (t) => t.some((w) => /^منهم$/.test(w)), enPattern: /\bfrom among themselves\b/i },
  { id: 'heart', arTokens: (t) => t.some((w) => /قلوب|قلب/.test(w)), enPattern: /\bhearts?\b/i },
  { id: 'prayer', arTokens: (t, s) => s.some((w) => /صل[هوت]/.test(w)), enPattern: /\bprayer\b/i },
  { id: 'forgiving', arTokens: (t) => t.some((w) => /غفور|يغفر/.test(w)), enPattern: /\bforgiv(?:ing|e|es)\b/i },
  { id: 'knowing', arTokens: (t) => t.some((w) => /عليم|يعلم/.test(w)), enPattern: /\bknow(?:ing|s)?\b/i },
  { id: 'death', arTokens: (t) => t.some((w) => /موت|تموت|يموت/.test(w)), enPattern: /\b(?:death|die|dead)\b/i },
  { id: 'taste', arTokens: (t) => t.some((w) => /ذايق|يذق|تذوق/.test(w)), enPattern: /\btaste\b/i },
  { id: 'noah', arTokens: (t) => t.some((w) => /نوح/.test(w)), enPattern: /\bnoah\b/i },
  { id: 'thamud', arTokens: (t) => t.some((w) => /ثمود/.test(w)), enPattern: /\bthamûd\b/i },
  { id: 'water_pit', arTokens: (t) => t.some((w) => /الرس/.test(w)), enPattern: /\bwater-pit\b/i },
  { id: 'ad', arTokens: (t) => t.some((w) => /عاد$/.test(w)), enPattern: /\b’?ȃd\b/i },
  { id: 'pharaoh', arTokens: (t) => t.some((w) => /فرعون/.test(w)), enPattern: /\bpharaoh\b/i },
  { id: 'lot', arTokens: (t) => t.some((w) => /لوط/.test(w)), enPattern: /\blot\b/i },
  { id: 'forest', arTokens: (t) => t.some((w) => /الايك/.test(w)), enPattern: /\bforest\b/i },
  { id: 'tubba', arTokens: (t) => t.some((w) => /تبع/.test(w)), enPattern: /\btubba/i },
  // Fine-grained anchors for phrases whose English syntax can cross Arabic word boundaries.
  { id: 'deity', arTokens: (t) => t.some((w) => /اله/.test(w)), enPattern: /\bgod\b/i },
  { id: 'worthy_worship', arTokens: (t) => t.some((w) => /اله/.test(w)), enPattern: /\bworthy of worship\b/i },
  { id: 'except', arTokens: (t) => t.some((w) => /^الا$/.test(w)), enPattern: /\bexcept\b/i },
  { id: 'ever_living', arTokens: (t) => t.some((w) => /حي/.test(w)), enPattern: /\bever[- ]living\b/i },
  { id: 'all_sustaining', arTokens: (t) => t.some((w) => /قيوم/.test(w)), enPattern: /\ball[- ]sustaining\b/i },
  { id: 'guidance', arTokens: (t) => t.some((w) => /هد[ىي]/.test(w)), enPattern: /\b(?:guide|guidance)\b/i },
  { id: 'criterion', arTokens: (t) => t.some((w) => /فرقان/.test(w)), enPattern: /\b(?:standard|criterion)\b/i },
  { id: 'revelation', arTokens: (t) => t.some((w) => /ايت|ايات/.test(w)), enPattern: /\b(?:revelations?|verses?)\b/i },
  { id: 'severe', arTokens: (t) => t.some((w) => /شديد/.test(w)), enPattern: /\bsevere\b/i },
  { id: 'torment', arTokens: (t) => t.some((w) => /عذاب/.test(w)), enPattern: /\b(?:torment|punishment)\b/i },
  // Anchors for 21:87 (Dhun-Nun) and 3:26 (Sovereignty) to prevent clause-boundary drift.
  { id: 'dhun_nun', arTokens: (t) => t.some((w) => /النون|نون/.test(w)), enPattern: /\bwhale\b/i },
  { id: 'in_rage', arTokens: (t) => t.some((w) => /مغاضب/.test(w)), enPattern: /\brage\b/i },
  { id: 'thought_restrain', arTokens: (t) => t.some((w) => /فظن|ظن/.test(w)), enPattern: /\bthinking\b/i },
  { id: 'cried_out', arTokens: (t) => t.some((w) => /فنادي|نادي/.test(w)), enPattern: /\bcried\s+out\b/i },
  { id: 'darkness', arTokens: (t) => t.some((w) => /ظلمت|ظلمات/.test(w)), enPattern: /\bdarkness(?:es)?\b/i },
  { id: 'glory_be', arTokens: (t) => t.some((w) => /سبحنك|سبحانك/.test(w)), enPattern: /\bglory\s+be\s+to\s+you\b/i },
  { id: 'wrongdoers', arTokens: (t) => t.some((w) => /ظلمين|ظالمين/.test(w)), enPattern: /\bwrongdoers\b/i },
  { id: 'lord_authority', arTokens: (t) => t.some((w) => /^ملك$|^مالك$/.test(w)), enPattern: /\b(?:lord\s+over|sovereign|owner)\b/i },
  { id: 'grant_authority', arTokens: (t) => t.some((w) => /توتي/.test(w)), enPattern: /\bgive\s+(?:authority|sovereignty|dominion)\b/i },
  { id: 'remove_authority', arTokens: (t) => t.some((w) => /تنزع/.test(w)), enPattern: /\bremove\s+it\b|\btake\s+away\b/i },
  { id: 'honor_humiliate', arTokens: (t) => t.some((w) => /تعز/.test(w)), enPattern: /\bhonou?r\b/i },
  { id: 'humiliate', arTokens: (t) => t.some((w) => /تذل/.test(w)), enPattern: /\bhumiliat(?:e|es|ed|ing)\b/i },
  { id: 'retribution', arTokens: (t) => t.some((w) => /انتقام/.test(w)), enPattern: /\b(?:retribution|punishment)\b/i },
  { id: 'revealed', arTokens: (t) => t.some((w) => /نزل/.test(w)), enPattern: /\b(?:revealed|sent down)\b/i },
  { id: 'disbelieve', arTokens: (t) => t.some((w) => /كفر/.test(w)), enPattern: /\b(?:disbeliev\w*|reject\w*)\b/i },
  // Additional high-value anchors used to reject phrase-boundary shifts across the Quran.
  // These are validation signals, not a replacement for contextual semantic review.
  { id: 'make', arTokens: (t) => t.some((w) => /^(?:و|ف)?اجعل|جعل/.test(w)), enPattern: /\bmak(?:e|es|ing|ed)\b/i },
  { id: 'this', arTokens: (t) => t.some((w) => /^(?:و|ف)?هذا$|^(?:و|ف)?هذه$/.test(w)), enPattern: /\bthis\b/i },
  { id: 'city', arTokens: (t) => t.some((w) => /بلد/.test(w)), enPattern: /\bcit(?:y|ies)\b/i },
  { id: 'secure', arTokens: (t) => t.some((w) => /امن/.test(w)), enPattern: /\bsecure\b/i },
  { id: 'keep_away', arTokens: (t) => t.some((w) => /جنب/.test(w)), enPattern: /\b(?:keep|away|protect)\b/i },
  { id: 'children', arTokens: (t) => t.some((w) => /بني/.test(w)), enPattern: /\bchildren\b/i },
  { id: 'worship', arTokens: (t) => t.some((w) => /عبد/.test(w)), enPattern: /\bworship\b/i },
  { id: 'idols', arTokens: (t) => t.some((w) => /صنم/.test(w)), enPattern: /\bidols?\b/i },
  { id: 'lead_astray', arTokens: (t) => t.some((w) => /ضلل/.test(w)), enPattern: /\b(?:astray|stray|misled|mislead)\b/i },
  { id: 'many', arTokens: (t) => t.some((w) => /كثر/.test(w)), enPattern: /\b(?:many|much|numerous)\b/i },
  { id: 'follow', arTokens: (t) => t.some((w) => /تبع/.test(w)), enPattern: /\bfollow(?:s|ed|ing)?\b/i },
  { id: 'disobey', arTokens: (t) => t.some((w) => /عص[ىي]/.test(w)), enPattern: /\bdisobey\w*\b/i },
  { id: 'merciful', arTokens: (t) => t.some((w) => /رحيم|رحمن/.test(w)), enPattern: /\bmerciful\b/i },
  // Clause-level anchors keep predicates with the Arabic phrase that contains them.
  { id: 'do_good', arTokens: (t) => t.some((w) => /عملوا|اعملوا|يعملون|الصالحات|صالح/.test(w)), enPattern: /\b(?:do|does|doing) good\b|\bgood deeds?\b|\brighteous deeds?\b/i },
  { id: 'bring_forth', arTokens: (t) => t.some((w) => /انبت|نبت|نبته/.test(w)), enPattern: /\b(?:bring(?:ing)?\s+forth|produc(?:e|ed|es|ing)|bringing|caused\b[^.!?]{0,40}\bto\s+grow)\b/i },
  { id: 'spread_out', arTokens: (t) => t.some((w) => /^مددن/.test(w)), enPattern: /\bspread(?:\s+it)?\s+out\b/i },
  { id: 'placed_cast', arTokens: (t) => t.some((w) => /^(?:و|ف)?القين/.test(w)), enPattern: /\bplaced\b/i },
  { id: 'firm_mountains', arTokens: (t) => t.some((w) => /رواسي/.test(w)), enPattern: /\b(?:firm\s+mountains?|mountains?)\b/i },
  { id: 'pleasant_plant', arTokens: (t) => t.some((w) => /بهيج/.test(w)), enPattern: /\bpleasant\s+plant\b/i },
  { id: 'every_type', arTokens: (t) => t.some((w) => /^كل$/.test(w)) && t.some((w) => /زوج|نوع|صنف/.test(w)), enPattern: /\bevery\s+(?:type|kind)\b/i },
  { id: 'insight', arTokens: (t, s) => s.some((w) => /تبصر[هت]/.test(w)), enPattern: /\binsight\b/i },
  { id: 'palm_trees', arTokens: (t) => t.some((w) => /نخل/.test(w)), enPattern: /\bpalm\s+trees?\b/i },
  { id: 'towering', arTokens: (t) => t.some((w) => /باسق/.test(w)), enPattern: /\btowering\b/i },
  { id: 'clustered_fruit', arTokens: (t) => t.some((w) => /طلع|نضيد/.test(w)), enPattern: /\bclustered\s+fruit\b/i },
  { id: 'revive', arTokens: (t) => t.some((w) => /احيينا|يحيي/.test(w)), enPattern: /\brevive\b/i },
  { id: 'lifeless_land', arTokens: (t) => t.some((w) => /بلد[هت]|ميتا/.test(w)), enPattern: /\blifeless\s+land\b/i },
  { id: 'emergence', arTokens: (t) => t.some((w) => /خروج/.test(w)), enPattern: /\bemergence\b/i },
  { id: 'sun', arTokens: (t) => t.some((w) => /شمس/.test(w)), enPattern: /\bsun\b/i },
  { id: 'moon', arTokens: (t) => t.some((w) => /قمر/.test(w)), enPattern: /\bmoon\b/i },
  { id: 'believe', arTokens: (t) => t.some((w) => /^(?:و|ف)?امنوا$/.test(w)), enPattern: /\bbelieve(?:d|rs?)?\b/i },
  { id: 'ask', arTokens: (t) => t.some((w) => /يسال|سالو|تسال|سئل/.test(w)), enPattern: /\bask(?:s|ed|ing)?\b/i },
  { id: 'rivers', arTokens: (t) => t.some((w) => /نهر|انهار/.test(w)), enPattern: /\brivers?\b/i },
  { id: 'parents', arTokens: (t) => t.some((w) => /والدين|لولدين|ابوين|اباء/.test(w)), enPattern: /\bparents?\b/i },
  { id: 'relatives', arTokens: (t) => t.some((w) => /اقربين|اقربين/.test(w)), enPattern: /\brelatives?\b/i },
  { id: 'orphans', arTokens: (t) => t.some((w) => /يتامى|يتيم/.test(w)), enPattern: /\borphans?\b/i },
  { id: 'poor', arTokens: (t) => t.some((w) => /مساكين|مسكين/.test(w)), enPattern: /\bpoor\b/i },
  { id: 'travellers', arTokens: (t) => t.some((w) => /سبيل/.test(w)), enPattern: /\btravell?ers?\b/i },
  { id: 'birds', arTokens: (t) => t.some((w) => /طير/.test(w)), enPattern: /\bbirds?\b/i },
  { id: 'pathways', arTokens: (t) => t.some((w) => /سبل/.test(w)), enPattern: /\bpathways?\b/i },
  { id: 'scattered', arTokens: (t) => t.some((w) => /^(?:و|ف)?بث/.test(w)), enPattern: /\bscatter(?:ed|s|ing)?\b/i },
  { id: 'shook_shake', arTokens: (t) => t.some((w) => /تميد/.test(w)), enPattern: /\bshak(?:e|es|ing)\b/i },
  { id: 'warned', arTokens: (t) => t.some((w) => /توعدون|اوعد/.test(w)), enPattern: /\b(?:warned|threatened)\b/i },
  { id: 'speak', arTokens: (t) => t.some((w) => /تكلم|يكلم/.test(w)), enPattern: /\bspeak(?:s|ing)?\b/i },
  { id: 'hands', arTokens: (t) => t.some((w) => /ايدي|ايد/.test(w)), enPattern: /\bhands?\b/i },
  { id: 'testify', arTokens: (t) => t.some((w) => /تشهد|يشهد|اشهد|شهد/.test(w)), enPattern: /\b(?:testif(?:y|ies|ied)|witness(?:ed|es)?)\b/i },
  { id: 'feet', arTokens: (t) => t.some((w) => /ارجل/.test(w)), enPattern: /\bfeet\b|\bfoot\b/i },
  { id: 'commit', arTokens: (t) => t.some((w) => /يكسبون|تكسبون|كسب/.test(w)), enPattern: /\bcommit(?:s|ted|ting)?\b|\bearn(?:s|ed|ing)?\b/i },
  { id: 'seal', arTokens: (t) => t.some((w) => /نختم|يختم|ختم/.test(w)), enPattern: /\bseal(?:s|ed|ing)?\b/i },
  { id: 'mouths', arTokens: (t) => t.some((w) => /افواه/.test(w)), enPattern: /\bmouths?\b/i },
  { id: 'wicked', arTokens: (t) => t.some((w) => /مجرم/.test(w)), enPattern: /\b(?:wicked|wrongdoers|criminals|guilty)\b/i },
  { id: 'step_away', arTokens: (t) => t.some((w) => /امتازوا/.test(w)), enPattern: /\bstep\s+away\b|\bseparate\b/i },
  { id: 'enemy', arTokens: (t) => t.some((w) => /عدو/.test(w)), enPattern: /\benem(?:y|ies)\b|\bfoe\b/i },
  { id: 'burn', arTokens: (t) => t.some((w) => /اصلوها/.test(w)), enPattern: /\bburn\b|\broast\b/i },
];

// Bump this whenever persisted phrase-alignment semantics change. Older caches
// are reprocessed rather than silently reused under a newer validator.
export const QURAN_PHRASE_ALIGNMENT_VERSION = 15;

function extractTokensAndSkeletons(arabicText: string): { norms: string[]; skels: string[] } {
  const norms = arabicText.split(/\s+/).map(normalizeArabicToken).filter(Boolean);
  const skels = norms.map((w) => canonicalArabicSkeleton(w));
  return { norms, skels };
}

const CLAUSE_SPLIT_RE = /^(?:[.;:!?—]+[”"'’)]*|,[”"'’)]*(?=\s|$))/;
const UNPUNCTUATED_CLAUSE_CUT_RE = /\b(?:that|which|who|whom|whose|where|when|while|because|and|but|so|(?:you|they|we|he|she|it)\s+(?:were|are|have|had|used|will|would|could|can|may|might|did|do))\b/gi;

function findUnbracketedClauseBoundaryBefore(text: string, minIdx: number, maxIdx: number): number {
  let depth = 0;
  const unbracketedStarts: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '˹') depth++;
    else if (ch === '˺') depth = Math.max(0, depth - 1);
    else if (depth === 0 && i >= minIdx && i <= maxIdx) {
      unbracketedStarts.push(i);
    }
  }
  const allowed = new Set(unbracketedStarts);
  UNPUNCTUATED_CLAUSE_CUT_RE.lastIndex = 0;
  const hits: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = UNPUNCTUATED_CLAUSE_CUT_RE.exec(text)) !== null) {
    if (m.index > minIdx && m.index <= maxIdx && allowed.has(m.index)) {
      hits.push(m.index);
    }
  }
  return hits.length ? hits[0] : -1;
}

function scopePartialEnglish(
  cleanEn: string,
  arabicWords: string[],
  fullVerseWordCount: number,
  verseStartOffset: number,
  fullVerseWords?: string[],
): string {
  if (fullVerseWordCount <= 0 || (verseStartOffset === 0 && arabicWords.length >= fullVerseWordCount)) {
    return cleanEn;
  }
  const rawPartialUnits = splitKeepingBrackets(cleanEn, CLAUSE_SPLIT_RE);
  const sliceToks = extractTokensAndSkeletons(arabicWords.join(' '));
  const prefixWords = fullVerseWords && verseStartOffset > 0 ? fullVerseWords.slice(0, verseStartOffset) : [];
  const suffixWords = fullVerseWords && verseStartOffset + arabicWords.length < fullVerseWords.length
    ? fullVerseWords.slice(verseStartOffset + arabicWords.length)
    : [];
  const prefixToks = prefixWords.length ? extractTokensAndSkeletons(prefixWords.join(' ')) : null;
  const suffixToks = suffixWords.length ? extractTokensAndSkeletons(suffixWords.join(' ')) : null;

  if (rawPartialUnits.length >= 2) {
    const matchedUnitIndices: number[] = [];
    for (const anchor of ARABIC_ENGLISH_ANCHORS) {
      if (!anchor.arTokens(sliceToks.norms, sliceToks.skels)) continue;
      for (let ui = 0; ui < rawPartialUnits.length; ui++) {
        if (anchor.enPattern.test(rawPartialUnits[ui])) {
          matchedUnitIndices.push(ui);
        }
      }
    }
    if (matchedUnitIndices.length) {
      const minUi = verseStartOffset === 0 ? 0 : Math.min(...matchedUnitIndices);
      const maxUi = verseStartOffset + arabicWords.length >= fullVerseWordCount
        ? rawPartialUnits.length - 1
        : Math.max(...matchedUnitIndices);
      return rawPartialUnits.slice(minUi, maxUi + 1).join(' ');
    }
    return '';
  }

  // Single punctuation-free sentence (e.g. "This is the Hell you were warned of."):
  // If an unrecited prefix/suffix anchor appears in the English while a recited anchor matches on our side,
  // trim cleanly at the unbracketed relative/clause boundary between them without inventing or altering words.
  if (prefixToks || suffixToks) {
    let maxRecitedEnd = -1;
    let minRecitedStart = cleanEn.length;
    for (const anchor of ARABIC_ENGLISH_ANCHORS) {
      if (!anchor.arTokens(sliceToks.norms, sliceToks.skels)) continue;
      const m = cleanEn.match(anchor.enPattern);
      if (m && typeof m.index === 'number') {
        minRecitedStart = Math.min(minRecitedStart, m.index);
        maxRecitedEnd = Math.max(maxRecitedEnd, m.index + m[0].length);
      }
    }
    if (maxRecitedEnd >= 0) {
      if (verseStartOffset === 0 && suffixToks) {
        let minUnrecitedSuffix = Number.POSITIVE_INFINITY;
        for (const anchor of ARABIC_ENGLISH_ANCHORS) {
          if (anchor.arTokens(sliceToks.norms, sliceToks.skels)) continue;
          if (!anchor.arTokens(suffixToks.norms, suffixToks.skels)) continue;
          const m = cleanEn.match(anchor.enPattern);
          if (m && typeof m.index === 'number' && m.index >= maxRecitedEnd) {
            minUnrecitedSuffix = Math.min(minUnrecitedSuffix, m.index);
          }
        }
        if (Number.isFinite(minUnrecitedSuffix)) {
          const cutIdx = findUnbracketedClauseBoundaryBefore(cleanEn, maxRecitedEnd, minUnrecitedSuffix);
          if (cutIdx > 0) return cleanEn.slice(0, cutIdx).trim();
        }
      }
      if (verseStartOffset > 0 && prefixToks) {
        let maxUnrecitedPrefixEnd = -1;
        for (const anchor of ARABIC_ENGLISH_ANCHORS) {
          if (anchor.arTokens(sliceToks.norms, sliceToks.skels)) continue;
          if (!anchor.arTokens(prefixToks.norms, prefixToks.skels)) continue;
          const m = cleanEn.match(anchor.enPattern);
          if (m && typeof m.index === 'number' && m.index + m[0].length <= minRecitedStart) {
            maxUnrecitedPrefixEnd = Math.max(maxUnrecitedPrefixEnd, m.index + m[0].length);
          }
        }
        if (maxUnrecitedPrefixEnd >= 0) {
          const cutIdx = findUnbracketedClauseBoundaryBefore(cleanEn, maxUnrecitedPrefixEnd, minRecitedStart);
          if (cutIdx > 0) return cleanEn.slice(cutIdx).trim();
        }
      }
    }
  }
  return cleanEn;
}

function joinEnglishUnits(parts: string[]): string {
  let out = '';
  for (const part of parts) {
    const clean = part.trim();
    if (!clean) continue;
    if (!out) {
      out = clean;
    } else if (/—$/.test(out)) {
      out += clean;
    } else {
      out += ` ${clean}`;
    }
  }
  return out;
}

function extractEnglishClauseUnits(
  scopedEnglish: string,
  targetMinUnits: number,
  chunkTokens?: Array<{ norms: string[]; skels: string[] }>,
): string[] {
  const rawUnits = splitKeepingBrackets(scopedEnglish, CLAUSE_SPLIT_RE);
  let units: string[] = [];
  for (let i = 0; i < rawUnits.length; i++) {
    const cur = rawUnits[i];
    const curWc = cur.split(/\s+/).filter(Boolean).length;
    const hasStandaloneAnchor = curWc <= 1 && ARABIC_ENGLISH_ANCHORS.some((a) => a.enPattern.test(cur));
    const isIntroLead = /^˹?O\s+[^,]+,?˺$/i.test(cur) || /^(Say|Ask|Tell\s+them),$/i.test(cur);
    if (i < rawUnits.length - 1 && (isIntroLead || (curWc <= 1 && !hasStandaloneAnchor))) {
      rawUnits[i + 1] = joinEnglishUnits([cur, rawUnits[i + 1]]);
    } else {
      units.push(cur);
    }
  }
  if (!units.length) units = rawUnits;

  // Step 1: Split any English clause that bridges unique anchors from >= 2 different Arabic chunks.
  if (chunkTokens && chunkTokens.length >= 2) {
    let anchorGuard = 0;
    while (anchorGuard < 12) {
      anchorGuard++;
      let splitApplied = false;
      for (let ui = 0; ui < units.length; ui++) {
        const uWords = units[ui].split(/\s+/).filter(Boolean);
        if (uWords.length < 5) continue;
        const wordChunkHits: Array<{ wordIdx: number; chunkIdx: number }> = [];
        for (const anchor of ARABIC_ENGLISH_ANCHORS) {
          const matchedChunks: number[] = [];
          for (let ci = 0; ci < chunkTokens.length; ci++) {
            if (anchor.arTokens(chunkTokens[ci].norms, chunkTokens[ci].skels)) matchedChunks.push(ci);
          }
          if (matchedChunks.length !== 1) continue;
          const targetChunk = matchedChunks[0];
          const fullMatch = units[ui].match(anchor.enPattern);
          if (fullMatch && typeof fullMatch.index === 'number') {
            const wi = units[ui].slice(0, fullMatch.index).trim().split(/\s+/).filter(Boolean).length;
            wordChunkHits.push({ wordIdx: Math.min(uWords.length - 1, wi), chunkIdx: targetChunk });
          }
        }
        if (wordChunkHits.length >= 2) {
          wordChunkHits.sort((a, b) => a.wordIdx - b.wordIdx);
          for (let h = 0; h < wordChunkHits.length - 1; h++) {
            const left = wordChunkHits[h];
            const right = wordChunkHits[h + 1];
            if (left.chunkIdx < right.chunkIdx && right.wordIdx > left.wordIdx) {
              const split = splitLongEnglishUnit(units[ui], [left.wordIdx + 1, right.wordIdx], false);
              if (split.length === 2) {
                units = [...units.slice(0, ui), ...split, ...units.slice(ui + 1)];
                splitApplied = true;
                break;
              }
            }
          }
        }
        if (splitApplied) break;
      }
      if (!splitApplied) break;
    }
  }

  // Step 2: Ensure at least targetMinUnits and split very long multi-part units at syntactic connectors.
  let guard = 0;
  while (guard < 16) {
    guard++;
    let longestIdx = -1;
    let longestWords = 0;
    for (let i = 0; i < units.length; i++) {
      const wc = units[i].split(/\s+/).length;
      if (wc > longestWords) {
        longestWords = wc;
        longestIdx = i;
      }
    }
    const needMoreUnits = units.length < targetMinUnits && longestWords > 2;
    const tooLongForShortPhrase = targetMinUnits >= 2 && longestWords > 9;
    if (longestIdx < 0 || (!needMoreUnits && !tooLongForShortPhrase)) break;
    const split = splitLongEnglishUnit(units[longestIdx], undefined, needMoreUnits || longestWords >= 12);
    if (split.length < 2) break;
    units = [...units.slice(0, longestIdx), ...split, ...units.slice(longestIdx + 1)];
  }
  return units;
}

export function sliceCanonicalEnglishByTokenRanges(
  fullEnglish: string,
  ranges: PhraseTranslationTokenRange[],
  isPartial = false,
  minConfidence = 0.85,
): string[] {
  const tokenSpans = Array.from(fullEnglish.matchAll(/\S+/g)).map((m) => ({
    start: m.index ?? 0,
    end: (m.index ?? 0) + m[0].length,
  }));
  if (!tokenSpans.length || !ranges.length) throw new Error('Empty canonical translation or phrase-range list.');
  if (!isPartial && ranges[0].startToken !== 0) throw new Error('Phrase alignment omitted the beginning of the canonical translation.');
  let expectedStart = ranges[0].startToken;
  if (!Number.isInteger(expectedStart) || expectedStart < 0) throw new Error('Invalid first English token index.');
  const parts: string[] = [];
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i];
    if (!Number.isInteger(range.startToken) || !Number.isInteger(range.endToken)
      || range.startToken !== expectedStart || range.endToken < range.startToken
      || range.endToken >= tokenSpans.length) {
      throw new Error(`English token ranges are not a contiguous exact partition at phrase ${i + 1}.`);
    }
    if (!Number.isFinite(range.confidence) || range.confidence < minConfidence || range.confidence > 1) {
      throw new Error(`Semantic English alignment confidence is too low for phrase ${i + 1}.`);
    }
    parts.push(fullEnglish.slice(tokenSpans[range.startToken].start, tokenSpans[range.endToken].end).trim());
    expectedStart = range.endToken + 1;
  }
  if (!isPartial && expectedStart !== tokenSpans.length) throw new Error('Phrase alignment omitted the end of the canonical translation.');
  if (isPartial && expectedStart <= ranges[0].startToken) throw new Error('Partial English alignment is empty.');
  return parts;
}

export function computeEnglishCharSpans(
  phraseEnglishList: string[],
  fullEnglish: string,
): Array<{ englishCharStart: number; englishCharEnd: number }> {
  const normalizedFull = fullEnglish.replace(/\s+/g, ' ').trim();
  const spans: Array<{ englishCharStart: number; englishCharEnd: number }> = [];
  let cursor = 0;
  for (const rawPhrase of phraseEnglishList) {
    const phrase = rawPhrase.replace(/\s+/g, ' ').trim();
    if (!phrase) {
      spans.push({ englishCharStart: cursor, englishCharEnd: cursor });
      continue;
    }
    const idx = normalizedFull.indexOf(phrase, cursor);
    if (idx < 0) {
      throw new Error(
        `English subtitle segment is not an exact, ordered slice of the supplied translation: "${phrase.slice(0, 80)}".`,
      );
    }
    spans.push({ englishCharStart: idx, englishCharEnd: idx + phrase.length });
    cursor = idx + phrase.length;
  }
  return spans;
}

export function alignEnglishToArabicChunks(
  englishText: string,
  arabicWords: string[],
  chunks: PhraseRange[],
  fullVerseWordCount = arabicWords.length,
  verseStartOffset = 0,
  fullVerseWords?: string[],
): string[] {
  const cleanEn = englishText.trim();
  if (!chunks.length) return [];
  if (chunks.length === 1 && verseStartOffset === 0 && arabicWords.length === fullVerseWordCount) {
    return [cleanEn];
  }

  const chunkTokens = chunks.map((c) => extractTokensAndSkeletons(arabicWords.slice(c.startIdx, c.endIdx + 1).join(' ')));
  const scopedEnglish = scopePartialEnglish(cleanEn, arabicWords, fullVerseWordCount, verseStartOffset, fullVerseWords);
  if (!scopedEnglish.trim()) {
    throw new Error('Cannot safely align a partial Ayah: no reliable Arabic-English semantic anchor was found.');
  }
  const units = extractEnglishClauseUnits(scopedEnglish, chunks.length, chunkTokens);

  if (chunks.length === 1) return [units.join(' ').trim()];
  if (units.length < chunks.length) {
    throw new Error(`Syntactic English alignment produced fewer syntactic clauses (${units.length}) than Arabic chunks (${chunks.length}); refusing percentage split.`);
  }

  // Precompute active Arabic-English lexical anchors across chunks and English units.
  const M = chunks.length;
  const U = units.length;
  const activeAnchors: Array<{ arHits: boolean[]; enHits: boolean[]; weight: number }> = [];
  for (const anchor of ARABIC_ENGLISH_ANCHORS) {
    const arHits = chunkTokens.map((ct) => anchor.arTokens(ct.norms, ct.skels));
    const enHits = units.map((u) => anchor.enPattern.test(u));
    const arCount = arHits.filter(Boolean).length;
    const enCount = enHits.filter(Boolean).length;
    if (arCount >= 1 && enCount >= 1) {
      const weight = (arCount === 1 && enCount === 1) ? 1.45 : (arCount === 1 || enCount === 1 ? 0.55 : 0.20);
      activeAnchors.push({ arHits, enHits, weight });
    }
  }

  // DP to partition U English units across M Arabic chunks proportionally + punctuation + semantic anchors.
  const unitWordCounts = units.map((u) => u.split(/\s+/).filter(Boolean).length);
  const totalUnitWords = unitWordCounts.reduce((a, b) => a + b, 0);
  const totalArBase = Math.max(1, countArabicBaseChars(arabicWords.join(' ')));

  const arCum = new Array<number>(M + 1).fill(0);
  for (let i = 0; i < M; i++) {
    const chunkText = arabicWords.slice(chunks[i].startIdx, chunks[i].endIdx + 1).join(' ');
    arCum[i + 1] = arCum[i] + Math.max(1, countArabicBaseChars(chunkText)) / totalArBase;
  }
  const enCum = new Array<number>(U + 1).fill(0);
  for (let j = 0; j < U; j++) {
    enCum[j + 1] = enCum[j] + unitWordCounts[j] / Math.max(1, totalUnitWords);
  }

  const dp = Array.from({ length: M + 1 }, () => new Float64Array(U + 1).fill(1e9));
  const back = Array.from({ length: M + 1 }, () => new Int32Array(U + 1).fill(-1));
  dp[0][0] = 0;

  for (let i = 1; i <= M; i++) {
    const chunkIdx = i - 1;
    const chunkHasWaqf = WAQF_MARK_RE.test(arabicWords[chunks[chunkIdx].endIdx] || '');
    for (let j = i; j <= U - (M - i); j++) {
      for (let prevJ = i - 1; prevJ < j; prevJ++) {
        if (dp[i - 1][prevJ] >= 1e8) continue;
        const propDiff = Math.abs((enCum[j] - enCum[prevJ]) - (arCum[i] - arCum[i - 1]));
        const cumDiff = Math.abs(enCum[j] - arCum[i]);
        const unitEndsPunct = /[.,;:!?—”]$/.test(units[j - 1]);
        const punctBonus = (chunkHasWaqf && unitEndsPunct) ? -0.22 : (unitEndsPunct ? -0.05 : 0);
        // Penalize packing an interior sentence-ending punctuation mark plus a new sentence into the same chunk.
        let interiorSentencePenalty = 0;
        for (let u = prevJ; u < j - 1; u++) {
          if (/[.!?][”"'’˺]*$/.test(units[u])) interiorSentencePenalty += 0.65;
        }

        let anchorDelta = 0;
        for (const a of activeAnchors) {
          const arInChunk = a.arHits[chunkIdx];
          let enInSpan = false;
          for (let u = prevJ; u < j; u++) {
            if (a.enHits[u]) { enInSpan = true; break; }
          }
          if (arInChunk && enInSpan) anchorDelta -= a.weight * 0.85;
          else if (arInChunk !== enInSpan) anchorDelta += a.weight * 1.45;
        }

        const cost = dp[i - 1][prevJ] + propDiff * 2.1 + cumDiff * 1.0 + punctBonus + interiorSentencePenalty + anchorDelta;
        if (cost < dp[i][j]) {
          dp[i][j] = cost;
          back[i][j] = prevJ;
        }
      }
    }
  }

  const bounds = new Array<number>(M + 1);
  bounds[M] = U;
  let cur = U;
  for (let i = M; i >= 1; i--) {
    const p = back[i][cur];
    bounds[i - 1] = p >= 0 ? p : i - 1;
    cur = bounds[i - 1];
  }

  const out: string[] = [];
  for (let i = 0; i < M; i++) {
    out.push(joinEnglishUnits(units.slice(bounds[i], bounds[i + 1])));
  }

  // Proportional DP is only a candidate generator. Never accept its output
  // unless ordered reconstruction AND all known unique semantic anchors agree.
  const candidate = chunks.map((chunk, i) => ({
    arabic: arabicWords.slice(chunk.startIdx, chunk.endIdx + 1).join(' '),
    english: out[i],
  }));
  const partial = verseStartOffset > 0 || arabicWords.length < fullVerseWordCount;
  const check = validateVersePhraseList(candidate, cleanEn, { isPartial: partial });
  if (!check.ok) {
    throw new Error(`Refusing unsafe Arabic-English phrase alignment: ${check.reason || 'semantic alignment failed'}`);
  }
  return out;
}

function englishWordsNormalized(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[˹˺“”"'’.,;:!?—\-()]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

function isContiguousTokenSubsequence(needle: string[], haystack: string[]): boolean {
  if (!needle.length || needle.length > haystack.length) return false;
  for (let start = 0; start <= haystack.length - needle.length; start++) {
    let allMatch = true;
    for (let j = 0; j < needle.length; j++) {
      if (haystack[start + j] !== needle[j]) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) return true;
  }
  return false;
}

export function validateEnglishMatchesSource(phraseEnglish: string, fullVerseEnglish: string): boolean {
  const clean = phraseEnglish.trim();
  if (!clean || /[\u0600-\u06FF]/.test(clean)) return false;
  const phraseWords = englishWordsNormalized(clean);
  const fullWords = englishWordsNormalized(fullVerseEnglish);
  if (!phraseWords.length || !fullWords.length) return false;
  return isContiguousTokenSubsequence(phraseWords, fullWords);
}

interface RequiredSemanticPhrase {
  id: string;
  arabicPattern: RegExp;
  englishPattern: RegExp;
}

// Multiword meaning units that must never be split between captions. These
// complement single-word anchors: e.g. تَأْتِيهِم is translated as the whole
// expression “comes to them”, not “comes” in one caption and “to them” in next.
const REQUIRED_SEMANTIC_PHRASES: RequiredSemanticPhrase[] = [
  { id: 'comes_to_them', arabicPattern: /(?:تاتيهم|ياتيهم)/, englishPattern: /\bcomes?\s+to\s+them\b/gi },
  { id: 'came_to_them', arabicPattern: /(?:جاءهم|جاءتهم)/, englishPattern: /\bcame\s+to\s+them\b/gi },
  { id: 'news_and_consequences', arabicPattern: /يأتيهم.*انباء|ياتيهم.*انب(?:ا|و)/, englishPattern: /\bface\s+the\s+consequences\b/gi },
  { id: 'would_have_said', arabicPattern: /لقال|لقالو/, englishPattern: /\bwould\s+(?:still\s+)?have\s+said\b/gi },
  { id: 'would_be_overtaken', arabicPattern: /حاق/, englishPattern: /\b(?:were|was)\s+overtaken\b/gi },
  { id: 'more_established_than_you', arabicPattern: /مكن.*لكم|لكم.*مكن/, englishPattern: /\bmore\s+established\s+in\s+the\s+land\s+than\s+you\b/gi },
  { id: 'guardian', arabicPattern: /وليا/, englishPattern: /\bguardian\b/gi },
  { id: 'originator', arabicPattern: /فاطر/, englishPattern: /\boriginator\b/gi },
  { id: 'provides_for_all', arabicPattern: /يطعم/, englishPattern: /\bprovides?\s+for\s+all\b/gi },
  { id: 'not_in_need_of_provision', arabicPattern: /لا.*يطعم|يطعم.*لا/, englishPattern: /\bnot\s+in\s+need\s+of\s+provision\b/gi },
  { id: 'placed_upon_it', arabicPattern: /القينا\s+فيها/, englishPattern: /\bplaced\s+(?:upon|in)\s+it\b/gi },
  { id: 'produced_in_it', arabicPattern: /انبتنا\s+فيها/, englishPattern: /\bproduc(?:e|ed)\s+in\s+it\b/gi },
];

function validateRequiredSemanticPhrases(
  phrases: Array<{ arabic: string; english: string }>,
  fullEnglish: string,
  isPartial = false,
): { ok: boolean; reason?: string } {
  const normalizedFullEnglish = fullEnglish.replace(/\s+/g, ' ').trim();
  const joinedPhraseEnglish = phrases.map((phrase) => phrase.english.trim()).join(' ').replace(/\s+/g, ' ').trim();
  const partialOffset = isPartial ? normalizedFullEnglish.indexOf(joinedPhraseEnglish) : 0;
  // A partial recitation may begin mid-translation. Only run offset-aware
  // semantic phrase checks when its exact canonical slice can be located.
  if (isPartial && partialOffset < 0) return { ok: true };
  const baseEnglishTokenOffset = partialOffset > 0
    ? normalizedFullEnglish.slice(0, partialOffset).split(/\s+/).filter(Boolean).length
    : 0;
  const englishTokenSpans = Array.from(normalizedFullEnglish.matchAll(/\S+/g)).map((match) => ({
    start: match.index ?? 0,
    end: (match.index ?? 0) + match[0].length,
  }));
  const englishPhraseRanges: Array<{ start: number; end: number }> = [];
  let englishCursor = 0;
  for (const phrase of phrases) {
    const count = (phrase.english.match(/\S+/g) || []).length;
    englishPhraseRanges.push({ start: baseEnglishTokenOffset + englishCursor, end: baseEnglishTokenOffset + englishCursor + count - 1 });
    englishCursor += count;
  }

  const arabicTokens = phrases.flatMap((phrase) => getDisplayArabicWords(phrase.arabic).map(normalizeArabicToken));
  const arabicPhraseRanges: Array<{ start: number; end: number }> = [];
  let arabicCursor = 0;
  for (const phrase of phrases) {
    const count = getDisplayArabicWords(phrase.arabic).length;
    arabicPhraseRanges.push({ start: arabicCursor, end: arabicCursor + count - 1 });
    arabicCursor += count;
  }
  const arabicText = arabicTokens.join(' ');

  const ownerOfToken = (ranges: Array<{ start: number; end: number }>, tokenIndex: number): number =>
    ranges.findIndex((range) => tokenIndex >= range.start && tokenIndex <= range.end);

  const tokenRangeForMatch = (
    text: string,
    spans: Array<{ start: number; end: number }>,
    matchStart: number,
    matchEnd: number,
  ): { startToken: number; endToken: number } | null => {
    const startToken = spans.findIndex((span) => span.start <= matchStart && span.end > matchStart);
    let endToken = -1;
    for (let i = 0; i < spans.length; i++) {
      if (spans[i].end <= matchEnd) endToken = i;
      else break;
    }
    return startToken >= 0 && endToken >= startToken ? { startToken, endToken } : null;
  };

  const arabicTokenSpans: Array<{ start: number; end: number }> = [];
  let arabicTextCursor = 0;
  for (const token of arabicTokens) {
    arabicTokenSpans.push({ start: arabicTextCursor, end: arabicTextCursor + token.length });
    arabicTextCursor += token.length + 1;
  }

  for (const requirement of REQUIRED_SEMANTIC_PHRASES) {
    const arPattern = new RegExp(requirement.arabicPattern.source, 'g');
    const arMatches = Array.from(arabicText.matchAll(arPattern));
    const enPattern = new RegExp(requirement.englishPattern.source, 'gi');
    const enMatches = Array.from(fullEnglish.matchAll(enPattern));
    // A unique, exact phrase pair can be checked deterministically. Repeated
    // occurrences are left to the general ordered anchors and Gemini alignment.
    if (arMatches.length !== 1 || enMatches.length !== 1) continue;

    const arMatch = arMatches[0];
    const enMatch = enMatches[0];
    if (arMatch.index === undefined || enMatch.index === undefined) continue;
    const arRange = tokenRangeForMatch(arabicText, arabicTokenSpans, arMatch.index, arMatch.index + arMatch[0].length);
    const enRange = tokenRangeForMatch(fullEnglish, englishTokenSpans, enMatch.index, enMatch.index + enMatch[0].length);
    if (!arRange || !enRange) continue;

    const arStartPhrase = ownerOfToken(arabicPhraseRanges, arRange.startToken);
    const arEndPhrase = ownerOfToken(arabicPhraseRanges, arRange.endToken);
    const enStartPhrase = ownerOfToken(englishPhraseRanges, enRange.startToken);
    const enEndPhrase = ownerOfToken(englishPhraseRanges, enRange.endToken);
    if (arStartPhrase !== enStartPhrase || arEndPhrase !== enEndPhrase
      || arStartPhrase !== arEndPhrase || enStartPhrase !== enEndPhrase) {
      const all = [arStartPhrase, arEndPhrase, enStartPhrase, enEndPhrase].filter((value) => value >= 0);
      const low = Math.min(...all);
      const high = Math.max(...all);
      return {
        ok: false,
        reason: `anchor "${requirement.id}" misaligned between phrase ${low} and ${high}`,
      };
    }
  }
  return { ok: true };
}

export function validateVersePhraseList(
  phrases: Array<{ arabic: string; english: string }>,
  fullEnglish: string,
  options: { isPartial?: boolean; fullArabic?: string; verseWordStart?: number } = {},
): { ok: boolean; reason?: string } {
  if (!phrases.length) return { ok: false, reason: 'empty phrase list' };
  const fullTokens = englishWordsNormalized(fullEnglish);
  if (!fullTokens.length) return { ok: false, reason: 'empty verse english' };

  const fullCounts = new Map<string, number>();
  for (const w of fullTokens) fullCounts.set(w, (fullCounts.get(w) || 0) + 1);

  const phraseTokenLists: string[][] = [];
  const concatCounts = new Map<string, number>();
  let totalGotWords = 0;

  for (let i = 0; i < phrases.length; i++) {
    const en = String(phrases[i].english || '').trim();
    if (!en || /[\u0600-\u06FF]/.test(en)) return { ok: false, reason: `invalid english in phrase ${i}` };
    const opens = (en.match(/˹/g) || []).length;
    const closes = (en.match(/˺/g) || []).length;
    if (opens !== closes) return { ok: false, reason: `unbalanced brackets in phrase ${i}` };
    if (
      i > 0
      && /^˹[^˺]+˺[.!?]/.test(en)
      && !/[.!?][”"'’]*$/.test(String(phrases[i - 1].english || '').trim())
    ) {
      return { ok: false, reason: `orphaned trailing bracketed clarifier spilled onto phrase ${i}` };
    }

    const toks = englishWordsNormalized(en);
    if (!toks.length) return { ok: false, reason: `empty english tokens in phrase ${i}` };
    phraseTokenLists.push(toks);
    totalGotWords += toks.length;
    for (const w of toks) {
      const nextCount = (concatCounts.get(w) || 0) + 1;
      concatCounts.set(w, nextCount);
      if (nextCount > (fullCounts.get(w) || 0)) {
        return { ok: false, reason: `duplicated english word "${w}" across phrases` };
      }
    }

    // Check Arabic binder, verb-complement, verb-subject, spatial-modifier, and dangling-conjunction splits across adjacent phrases.
    if (i < phrases.length - 1) {
      if (/\b(?:and|or|but|yet|nor)$/i.test(en)) {
        return {
          ok: false,
          reason: `dangling coordinating conjunction between phrase ${i} and ${i + 1}`,
        };
      }
      const curArWords = getDisplayArabicWords(phrases[i].arabic);
      const nextArWords = getDisplayArabicWords(phrases[i + 1].arabic);
      const lastAr = curArWords[curArWords.length - 1] || '';
      const firstNextAr = nextArWords[0] || '';
      if (lastAr && !WAQF_MARK_RE.test(lastAr)) {
        const nextNorm = normalizeArabicToken(firstNextAr);
        if (!TANWIN_MARK_RE.test(lastAr) && isArabicBinderToken(lastAr)) {
          return { ok: false, reason: `split across Arabic grammatical binder "${lastAr} | ${firstNextAr}"` };
        }
        if (ARABIC_POST_MODIFIERS.has(nextNorm)) {
          return { ok: false, reason: `split before Arabic post-modifier "${lastAr} | ${firstNextAr}"` };
        }
        if (isUncomplementedSubjectVerb(lastAr) && isVerbPrepositionalComplement(firstNextAr, lastAr)) {
          return {
            ok: false,
            reason: `split Arabic verb from its prepositional complement between phrase ${i} and ${i + 1} ("${lastAr} | ${firstNextAr}")`,
          };
        }
        if (isUncomplementedFiniteImperfectVerb(lastAr) && isImmediateNominalArgument(firstNextAr)) {
          return {
            ok: false,
            reason: `split Arabic verb from its immediate subject between phrase ${i} and ${i + 1} ("${lastAr} | ${firstNextAr}")`,
          };
        }
        if (SPATIAL_PRONOUN_MODIFIER_RE.test(nextNorm)) {
          return {
            ok: false,
            reason: `split spatial modifier from its head between phrase ${i} and ${i + 1} ("${lastAr} | ${firstNextAr}")`,
          };
        }
      }
    }
  }

  if (totalGotWords > fullTokens.length) {
    return { ok: false, reason: `too many english words (${totalGotWords} > ${fullTokens.length})` };
  }
  if (!options.isPartial && totalGotWords !== fullTokens.length) {
    return { ok: false, reason: `omitted english words in full verse (${totalGotWords} !== ${fullTokens.length})` };
  }

  // Reject any adjacent 2+ word suffix/prefix overlap.
  for (let i = 0; i < phraseTokenLists.length - 1; i++) {
    const a = phraseTokenLists[i];
    const b = phraseTokenLists[i + 1];
    const maxOverlap = Math.min(a.length, b.length);
    for (let overlap = 2; overlap <= maxOverlap; overlap++) {
      if (a.slice(-overlap).join(' ') === b.slice(0, overlap).join(' ')) {
        return { ok: false, reason: `adjacent english clause repetition between phrase ${i} and ${i + 1}` };
      }
    }
  }

  // Strict ordered contiguous reconstruction check against canonical verse English:
  // prevents cross-Ayah leakage, reordered phrases, or non-contiguous edits.
  const concatTokens = phraseTokenLists.flat();
  if (!options.isPartial) {
    for (let ti = 0; ti < fullTokens.length; ti++) {
      if (concatTokens[ti] !== fullTokens[ti]) {
        return {
          ok: false,
          reason: `english word order mismatch at token ${ti} ("${concatTokens[ti] || ''}" !== "${fullTokens[ti]}")`,
        };
      }
    }
  } else if (!isContiguousTokenSubsequence(concatTokens, fullTokens)) {
    return { ok: false, reason: 'partial verse english does not form an ordered contiguous slice of canonical translation' };
  }

  // For partial recitations, reject unrecited English words whose lexical anchors sit strictly in the unrecited portion.
  if (options.isPartial && options.fullArabic) {
    const allWords = getDisplayArabicWords(options.fullArabic);
    const recitedWords = phrases.flatMap((p) => getDisplayArabicWords(p.arabic));
    const vStart = Math.max(0, Math.min(allWords.length - 1, options.verseWordStart ?? 0));
    const unrecitedWords = [
      ...allWords.slice(0, vStart),
      ...allWords.slice(Math.min(allWords.length, vStart + recitedWords.length)),
    ];
    if (unrecitedWords.length > 0) {
      const recToks = extractTokensAndSkeletons(recitedWords.join(' '));
      const unrecToks = extractTokensAndSkeletons(unrecitedWords.join(' '));
      const joinedEn = phrases.map((p) => p.english).join(' ');
      for (const anchor of ARABIC_ENGLISH_ANCHORS) {
        if (anchor.arTokens(recToks.norms, recToks.skels)) continue;
        if (!anchor.arTokens(unrecToks.norms, unrecToks.skels)) continue;
        anchor.enPattern.lastIndex = 0;
        if (anchor.enPattern.test(joinedEn)) {
          return { ok: false, reason: `partial verse english includes unrecited anchor "${anchor.id}"` };
        }
      }
    }
  }

  // Semantic anchors must remain aligned. Compare repeated anchor positions as
  // well as unique ones; matching full-verse word order alone is insufficient.
  if (phrases.length >= 2) {
    const pTokens = phrases.map((p) => extractTokensAndSkeletons(p.arabic));
    for (const anchor of ARABIC_ENGLISH_ANCHORS) {
      const arIdxList: number[] = [];
      const enIdxList: number[] = [];
      for (let i = 0; i < phrases.length; i++) {
        if (anchor.arTokens(pTokens[i].norms, pTokens[i].skels)) arIdxList.push(i);
        anchor.enPattern.lastIndex = 0;
        if (anchor.enPattern.test(phrases[i].english)) enIdxList.push(i);
      }
      if (arIdxList.length === 1 && enIdxList.length === 1 && arIdxList[0] !== enIdxList[0]) {
        return { ok: false, reason: `anchor "${anchor.id}" misaligned between phrase ${arIdxList[0]} and ${enIdxList[0]}` };
      }
      if (arIdxList.length >= 2 && arIdxList.length === enIdxList.length) {
        for (let occurrence = 0; occurrence < arIdxList.length; occurrence++) {
          if (arIdxList[occurrence] !== enIdxList[occurrence]) {
            return { ok: false, reason: `anchor "${anchor.id}" misaligned between phrase ${arIdxList[occurrence]} and ${enIdxList[occurrence]}` };
          }
        }
      }
    }
  }

  const requiredSemanticCheck = validateRequiredSemanticPhrases(phrases, fullEnglish, Boolean(options.isPartial));
  if (!requiredSemanticCheck.ok) return requiredSemanticCheck;

  return { ok: true };
}

export function validateStoredProjectSegments(
  segments: QuranAyahSegment[],
  index: QuranIndex,
): { ok: boolean; reason?: string } {
  if (!segments.length) return { ok: false, reason: 'no segments' };

  const grouped = new Map<string, QuranAyahSegment[]>();
  for (const seg of segments) {
    const ref = `${seg.surah}:${seg.ayah}`;
    const verse = index.byRef.get(ref);
    if (!verse) {
      return { ok: false, reason: `unknown Ayah reference ${ref}` };
    }
    const canonicalWords = getDisplayArabicWords(verse.arabic);
    const totalWords = canonicalWords.length;
    const startW = typeof seg.verseWordStart === 'number' ? seg.verseWordStart : 0;
    const endW = typeof seg.verseWordEnd === 'number' ? seg.verseWordEnd : totalWords - 1;
    if (
      !Number.isInteger(startW) ||
      !Number.isInteger(endW) ||
      startW < 0 ||
      endW >= totalWords ||
      startW > endW
    ) {
      return {
        ok: false,
        reason: `invalid word bounds [${startW}..${endW}] for ${ref} (totalWords=${totalWords})`,
      };
    }

    const keys = [...grouped.keys()];
    const lastKey = keys[keys.length - 1];
    if (lastKey && lastKey.startsWith(`${ref}#`)) {
      const group = grouped.get(lastKey)!;
      const prevSeg = group[group.length - 1];
      const prevEnd = typeof prevSeg.verseWordEnd === 'number'
        ? prevSeg.verseWordEnd
        : totalWords - 1;
      if (startW === prevEnd + 1) {
        group.push(seg);
        continue;
      }
      const isChronologicalRestart = startW === 0 && (prevEnd >= totalWords - 1 || seg.start >= prevSeg.end - 0.05);
      const isRepeatedMidPhrase = startW <= prevEnd && seg.start >= prevSeg.end - 0.02;
      const isNewRepeatedOccurrence = isChronologicalRestart || isRepeatedMidPhrase;
      if (!isNewRepeatedOccurrence) {
        return {
          ok: false,
          reason: `non-contiguous word slice in ${ref} (prevEnd=${prevEnd}, curStart=${startW})`,
        };
      }
    }
    grouped.set(`${ref}#${grouped.size}`, [seg]);
  }

  for (const [key, group] of grouped.entries()) {
    const ref = key.split('#')[0];
    const verse = index.byRef.get(ref);
    if (!verse) return { ok: false, reason: `unknown Ayah reference ${ref}` };
    const canonicalWords = getDisplayArabicWords(verse.arabic);
    const totalWords = canonicalWords.length;
    const firstStart = typeof group[0].verseWordStart === 'number' ? group[0].verseWordStart : 0;
    const lastEnd = typeof group[group.length - 1].verseWordEnd === 'number'
      ? group[group.length - 1].verseWordEnd!
      : totalWords - 1;
    const isPartial = firstStart > 0 || lastEnd < totalWords - 1;
    const reconstructedArabic = group.flatMap((g) => getDisplayArabicWords(g.arabic));
    const expectedArabic = canonicalWords.slice(firstStart, lastEnd + 1);
    if (
      reconstructedArabic.length !== expectedArabic.length ||
      reconstructedArabic.some((word, i) => normalizeArabicToken(word) !== normalizeArabicToken(expectedArabic[i]))
    ) {
      return { ok: false, reason: `Arabic word reconstruction mismatch in ${ref}` };
    }
    const check = validateVersePhraseList(
      group.map((g) => ({ arabic: g.arabic, english: g.english })),
      verse.english,
      { isPartial },
    );
    if (!check.ok) {
      return { ok: false, reason: `${ref}: ${check.reason || 'phrase validation failed'}` };
    }
  }
  return { ok: true };
}

export function assignPhraseTimings(
  occurrenceStart: number,
  occurrenceEnd: number,
  verseWordStart: number,
  wordTimings: WordTimingHint[] | undefined,
  chunks: PhraseRange[],
  arabicWords: string[],
  recitedWords?: RecitedWord[],
  verseTokens?: string[],
  speechIntervals?: Array<{ start: number; end: number }>,
): Array<{ start: number; end: number }> {
  const count = chunks.length;
  if (!count) return [];
  const hints = (wordTimings || []).filter((h) => Number.isFinite(h.start) && Number.isFinite(h.end) && h.end >= h.start);
  const hintsByPos = new Map<number, WordTimingHint[]>();
  for (const h of hints) {
    const arr = hintsByPos.get(h.versePos) || [];
    arr.push(h);
    hintsByPos.set(h.versePos, arr);
  }
  for (const arr of hintsByPos.values()) {
    arr.sort((a, b) => a.start - b.start || a.end - b.end);
  }

  const firstGlobal = verseWordStart + chunks[0].startIdx;
  const lastGlobal = verseWordStart + chunks[count - 1].endIdx;
  const firstWordHints = hintsByPos.get(firstGlobal);
  const lastWordHints = hintsByPos.get(lastGlobal);

  let safeStart = Number.isFinite(occurrenceStart) ? Math.max(0, occurrenceStart) : 0;
  let safeEnd = Number.isFinite(occurrenceEnd) ? Math.max(safeStart, occurrenceEnd) : safeStart;
  if (firstWordHints?.length) {
    safeStart = Math.max(0, firstWordHints[0].start);
  }
  if (lastWordHints?.length) {
    safeEnd = Math.max(safeStart, lastWordHints[lastWordHints.length - 1].end);
  }

  if (safeEnd - safeStart < 0.04 * count) {
    throw new Error(`Insufficient verified audio duration (${(safeEnd - safeStart).toFixed(3)}s) for ${count} subtitle phrase(s); refusing to extend captions beyond the recitation.`);
  }
  if (count === 1) {
    return [{ start: Number(safeStart.toFixed(3)), end: Number(safeEnd.toFixed(3)) }];
  }

  // Exact deterministic phrase timings when every phrase's opening & closing Arabic word has verified timings:
  //   phrase.start = start of first Arabic word in phrase
  //   phrase.end   = end of final Arabic word in phrase (snapping only across continuous-speech edges <= 0.08s; preserving real pauses!)
  const exactWordBounds = chunks.map((chunk) => {
    const sPos = verseWordStart + chunk.startIdx;
    const ePos = verseWordStart + chunk.endIdx;
    const sArr = hintsByPos.get(sPos);
    const eArr = hintsByPos.get(ePos);
    if (!sArr?.length || !eArr?.length) return null;
    const s = sArr[0].start;
    const e = eArr[eArr.length - 1].end;
    if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) return null;
    return { start: s, end: Math.max(s + 0.03, e) };
  });

  if (exactWordBounds.every((b) => b !== null)) {
    const out = (exactWordBounds as Array<{ start: number; end: number }>).map((b) => ({ ...b }));
    for (let k = 0; k < count - 1; k++) {
      const gap = out[k + 1].start - out[k].end;
      if (gap < 0) {
        // Overlapping word boxes (e.g. noisy STT hints): clamp cleanly at midpoint without discarding either word
        const mid = (out[k].end + out[k + 1].start) / 2;
        out[k].end = Math.max(out[k].start + 0.03, mid);
        out[k + 1].start = Math.min(out[k + 1].end - 0.03, out[k].end);
      } else if (gap <= 0.08) {
        // Continuous uninterrupted speech across phrase boundary: zero-blank-frame switch at next word's exact onset
        out[k].end = out[k + 1].start;
      }
      // Genuine pause (gap > 0.08s): keep out[k].end at final word end & out[k+1].start at next word start!
    }
    return out.map((b) => ({
      start: Number(Math.max(0, b.start).toFixed(3)),
      end: Number(Math.max(b.start + 0.03, b.end).toFixed(3)),
    }));
  }

  // Fallback for incomplete partial-hint cases (e.g. sparse unit-test mocks):
  // Anchor strictly on whatever real word timings / acoustic speech boundaries exist without extending ends.
  const weights = chunks.map((c) => {
    const slice = arabicWords.slice(c.startIdx, c.endIdx + 1);
    const acousticSum = slice.reduce((sum, tok) => sum + arabicAcousticDurationWeight(tok), 0);
    return Math.max(2, acousticSum);
  });
  const normRecited = (recitedWords || [])
    .map((w) => ({ tok: normalizeArabicToken(w.text), start: w.start, end: w.end }))
    .filter((w) => w.tok.length > 0 && Number.isFinite(w.start) && Number.isFinite(w.end));

  const phraseStarts: Array<number | null> = new Array(count).fill(null);
  const phraseEnds: Array<number | null> = new Array(count).fill(null);
  phraseStarts[0] = safeStart;
  phraseEnds[count - 1] = safeEnd;

  for (let k = 0; k < count - 1; k++) {
    const leftEndGlobal = verseWordStart + chunks[k].endIdx;
    const rightStartGlobal = verseWordStart + chunks[k + 1].startIdx;
    const leftHints = hints.filter((h) => h.versePos <= leftEndGlobal);
    const rightHints = hints.filter((h) => h.versePos >= rightStartGlobal);
    const lastLeft = leftHints.length ? leftHints[leftHints.length - 1] : undefined;
    const firstRight = rightHints.length ? rightHints[0] : undefined;

    let earliestRepeatBoundary: number | null = null;
    if (normRecited.length && verseTokens && rightStartGlobal < verseTokens.length) {
      const rTok1 = verseTokens[rightStartGlobal];
      const rTok2 = rightStartGlobal + 1 <= verseWordStart + chunks[k + 1].endIdx ? verseTokens[rightStartGlobal + 1] : '';
      const prevBoundaryFloor = (phraseStarts[k] ?? safeStart) + 0.35;
      const upperCeiling = firstRight ? firstRight.start - 0.15 : safeEnd;
      const leftTokenSet = new Set(
        verseTokens.slice(verseWordStart + chunks[k].startIdx, leftEndGlobal + 1),
      );
      for (let idx = 0; idx < normRecited.length; idx++) {
        const cur = normRecited[idx];
        if (cur.start < prevBoundaryFloor || cur.start > upperCeiling) continue;
        const twoWordMatch = Boolean(
          rTok2 &&
          idx + 1 < normRecited.length &&
          arabicTokenMatchCost(cur.tok, rTok1).matched &&
          arabicTokenMatchCost(normRecited[idx + 1].tok, rTok2).matched,
        );
        const uniqueSingleMatch =
          !rTok2 &&
          rTok1.length >= 3 &&
          !ARABIC_BINDERS.has(rTok1) &&
          arabicTokenMatchCost(cur.tok, rTok1).matched &&
          !leftTokenSet.has(rTok1);
        if (twoWordMatch || uniqueSingleMatch) {
          earliestRepeatBoundary = cur.start;
          break;
        }
      }
    }

    if (earliestRepeatBoundary !== null) {
      phraseEnds[k] = earliestRepeatBoundary;
      phraseStarts[k + 1] = earliestRepeatBoundary;
    } else if (lastLeft && firstRight && firstRight.start >= lastLeft.start - 0.05) {
      if (firstRight.start >= lastLeft.end - 0.05) {
        const gap = firstRight.start - lastLeft.end;
        if (lastLeft.versePos === leftEndGlobal && firstRight.versePos === rightStartGlobal) {
          phraseEnds[k] = gap <= 0.08 ? firstRight.start : lastLeft.end;
          phraseStarts[k + 1] = firstRight.start;
        } else if (firstRight.versePos === rightStartGlobal) {
          phraseEnds[k] = gap <= 0.12 ? firstRight.start : Math.max(lastLeft.end, firstRight.start);
          phraseStarts[k + 1] = firstRight.start;
        } else if (lastLeft.versePos === leftEndGlobal) {
          phraseEnds[k] = lastLeft.end;
          phraseStarts[k + 1] = gap <= 0.08 ? firstRight.start : lastLeft.end;
        } else {
          const leftMissing = Math.max(0, leftEndGlobal - lastLeft.versePos);
          const rightMissing = Math.max(0, firstRight.versePos - rightStartGlobal);
          const ratio = leftMissing / Math.max(1, leftMissing + rightMissing);
          const splitT = lastLeft.end + gap * ratio;
          phraseEnds[k] = splitT;
          phraseStarts[k + 1] = splitT;
        }
      } else {
        const mid = (lastLeft.end + firstRight.start) / 2;
        const clamped = Math.max(lastLeft.start + 0.06, Math.min(firstRight.end - 0.06, mid));
        phraseEnds[k] = clamped;
        phraseStarts[k + 1] = clamped;
      }
    } else if (!lastLeft && firstRight && firstRight.versePos === rightStartGlobal) {
      phraseEnds[k] = firstRight.start;
      phraseStarts[k + 1] = firstRight.start;
    } else if (lastLeft && !firstRight && lastLeft.versePos === leftEndGlobal) {
      phraseEnds[k] = lastLeft.end;
      phraseStarts[k + 1] = lastLeft.end;
    }
  }

  const activeIntervals = (speechIntervals || [])
    .filter((iv) => Number.isFinite(iv.start) && Number.isFinite(iv.end) && iv.end > iv.start)
    .sort((a, b) => a.start - b.start);

  const mapAcrossActiveSpeech = (t0: number, t1: number, u: number): number => {
    const clampedU = Math.max(0, Math.min(1, u));
    if (!activeIntervals.length) return t0 + (t1 - t0) * clampedU;
    const spanIvs = activeIntervals
      .filter((iv) => iv.end > t0 + 0.03 && iv.start < t1 - 0.03)
      .map((iv) => ({ start: Math.max(t0, iv.start), end: Math.min(t1, iv.end) }))
      .filter((iv) => iv.end - iv.start >= 0.05);
    if (!spanIvs.length) return t0 + (t1 - t0) * clampedU;
    const totalActive = spanIvs.reduce((s, iv) => s + (iv.end - iv.start), 0);
    if (totalActive <= 0.05) return t0 + (t1 - t0) * clampedU;
    let remaining = clampedU * totalActive;
    for (let idx = 0; idx < spanIvs.length; idx++) {
      const iv = spanIvs[idx];
      const len = iv.end - iv.start;
      if (remaining <= len + 1e-6 || idx === spanIvs.length - 1) {
        return Math.min(iv.end, iv.start + remaining);
      }
      remaining -= len;
    }
    return t0 + (t1 - t0) * clampedU;
  };

  // Fill any unresolved interior split boundaries
  let prevAnchorIdx = 0;
  let prevAnchorTime = phraseStarts[0]!;
  for (let i = 1; i <= count; i++) {
    const anchorTime = i === count ? phraseEnds[count - 1] : phraseStarts[i];
    if (anchorTime !== null && anchorTime !== undefined) {
      if (i - prevAnchorIdx > 1) {
        let spanWeight = 0;
        for (let k = prevAnchorIdx; k < i; k++) spanWeight += weights[k];
        let acc = 0;
        for (let k = prevAnchorIdx + 1; k < i; k++) {
          acc += weights[k - 1];
          const b = mapAcrossActiveSpeech(prevAnchorTime, anchorTime, acc / Math.max(1, spanWeight));
          if (phraseEnds[k - 1] === null) phraseEnds[k - 1] = b;
          if (phraseStarts[k] === null) phraseStarts[k] = b;
        }
      }
      prevAnchorIdx = i;
      prevAnchorTime = (i < count ? phraseEnds[i] : anchorTime) ?? anchorTime;
    }
  }

  const minDur = Math.min(0.18, (safeEnd - safeStart) / Math.max(1, count));
  const out: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < count; i++) {
    let s = phraseStarts[i] ?? (i > 0 ? out[i - 1].end : safeStart);
    let e = phraseEnds[i] ?? (i < count - 1 ? (phraseStarts[i + 1] ?? safeEnd) : safeEnd);
    if (i > 0 && s < out[i - 1].end) s = out[i - 1].end;
    if (e - s < minDur && i < count - 1 && (phraseStarts[i + 1] === null || e < s + minDur)) {
      e = Math.min(safeEnd - (count - 1 - i) * minDur, s + minDur);
    }
    if (!Number.isFinite(s) || !Number.isFinite(e) || e - s < 0.02) {
      throw new Error(`Invalid or collapsed audio-anchored subtitle interval at phrase ${i + 1}/${count}.`);
    }
    out.push({ start: Number(s.toFixed(3)), end: Number(e.toFixed(3)) });
  }
  return out;
}

function detectPauseIndices(
  verseWordStart: number,
  wordTimings: WordTimingHint[] | undefined,
  sliceLen: number,
): Set<number> {
  const pauses = new Set<number>();
  if (!wordTimings?.length) return pauses;
  const sorted = [...wordTimings].sort((a, b) => a.versePos - b.versePos || a.start - b.start);
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i];
    const b = sorted[i + 1];
    if (b.versePos === a.versePos + 1 && b.start - a.end >= 0.22) {
      const localIdx = a.versePos - verseWordStart;
      if (localIdx >= 0 && localIdx < sliceLen - 1) pauses.add(localIdx);
    }
  }
  return pauses;
}

export function isUnsafeArabicSplitBoundary(words: string[], splitIdx: number): boolean {
  if (splitIdx <= 0 || splitIdx >= words.length) return true;
  const lastWord = words[splitIdx - 1] || '';
  const nextWord = words[splitIdx] || '';
  const nextNorm = normalizeArabicToken(nextWord);
  const hasWaqf = WAQF_MARK_RE.test(lastWord);
  if (hasWaqf) return false;
  if (!TANWIN_MARK_RE.test(lastWord) && isArabicBinderToken(lastWord)) return true;
  if (isUncomplementedSubjectVerb(lastWord) && isVerbPrepositionalComplement(nextWord, lastWord)) return true;
  if (isUncomplementedVerbForPrep(lastWord) && isVerbPrepositionalComplement(nextWord, lastWord)) return true;
  if (isUncomplementedFiniteImperfectVerb(lastWord) && isImmediateNominalArgument(nextWord)) return true;
  if (SPATIAL_PRONOUN_MODIFIER_RE.test(nextNorm)) return true;
  // Do not split an indefinite noun/participle with tanwin from a short trailing dative/partitive preposition phrase (e.g. هُدٗى | لِّلنَّاسِ).
  if (TANWIN_MARK_RE.test(lastWord) && /^(?:لل|من|في|علي|الي)/.test(nextNorm) && words.length - splitIdx <= 2) return true;
  // Do not strand a construct head (idafa) like آلاء / رب / دين / أهل before its genitive noun.
  const lastNorm = normalizeArabicToken(lastWord);
  if (/^(?:الاء|ءالاء|اية|ءاية|ايات|ءايات|سبيل|اهل|اصحاب|ذو|ذي|ذات|كل|بعض|غير|مثل|عند|بين|فوق|تحت|دون|نعمت|رحمت)$/.test(lastNorm)) {
    return true;
  }
  return false;
}

function mergeUnsafeArabicConstructBoundaries(chunks: PhraseRange[], words: string[]): PhraseRange[] {
  const merged = chunks.map((chunk) => ({ ...chunk }));
  for (let i = 0; i < merged.length - 1;) {
    const lastWord = words[merged[i].endIdx] || '';
    const nextWord = words[merged[i + 1].startIdx] || '';
    const nextNorm = normalizeArabicToken(nextWord);
    const hasWaqf = WAQF_MARK_RE.test(lastWord);
    const unsafeBinder = !hasWaqf && !TANWIN_MARK_RE.test(lastWord) && isArabicBinderToken(lastWord);
    const unsafeVerbComplement = !hasWaqf && isUncomplementedSubjectVerb(lastWord) && isVerbPrepositionalComplement(nextWord, lastWord);
    const unsafeExtendedVerbPrep = !hasWaqf && !unsafeVerbComplement && isUncomplementedVerbForPrep(lastWord) && isVerbPrepositionalComplement(nextWord, lastWord);
    const unsafeImperfectSubject = !hasWaqf && isUncomplementedFiniteImperfectVerb(lastWord) && isImmediateNominalArgument(nextWord);
    const unsafeSpatialMod = !hasWaqf && SPATIAL_PRONOUN_MODIFIER_RE.test(nextNorm);
    if (unsafeExtendedVerbPrep && merged[i].endIdx - merged[i].startIdx >= 2) {
      // Shift the dangling finite verb forward onto its governed preposition/complement so phrases stay balanced.
      merged[i] = { startIdx: merged[i].startIdx, endIdx: merged[i].endIdx - 1 };
      merged[i + 1] = { startIdx: merged[i + 1].startIdx - 1, endIdx: merged[i + 1].endIdx };
      i++;
    } else if (unsafeBinder || unsafeVerbComplement || unsafeExtendedVerbPrep || unsafeImperfectSubject || unsafeSpatialMod) {
      merged[i] = { startIdx: merged[i].startIdx, endIdx: merged[i + 1].endIdx };
      merged.splice(i + 1, 1);
    } else {
      i++;
    }
  }
  return merged;
}

export function splitAyahOccurrenceDeterministic(
  segment: QuranAyahSegment,
  verse: QuranVerse,
  speechIntervals?: Array<{ start: number; end: number }>,
  deferEnglishAlignment = false,
  maxArabicWidthPx = DEFAULT_SAFE_ARABIC_MAX_PX,
  arabicFontSizePx = 54,
): QuranAyahSegment[] {
  const allArabicWords = getDisplayArabicWords(verse.arabic);
  const totalWords = allArabicWords.length;
  if (!totalWords) {
    return [{
      ...segment,
      isAyahEnd: segment.isAyahEnd ?? true,
      englishCharStart: segment.englishCharStart ?? 0,
      englishCharEnd: segment.englishCharEnd ?? verse.english.trim().length,
    }];
  }

  const verseWordStart = Math.max(0, Math.min(totalWords - 1, segment.verseWordStart ?? 0));
  const verseWordEnd = Math.max(verseWordStart, Math.min(totalWords - 1, segment.verseWordEnd ?? totalWords - 1));
  const sliceWords = allArabicWords.slice(verseWordStart, verseWordEnd + 1);
  const reachesEnd = verseWordEnd >= totalWords - 1;

  if (segment.audioRecoveredFromSpeechInterval && (!segment.wordTimings || !segment.wordTimings.length)) {
    const english = verseWordStart === 0 && reachesEnd
      ? verse.english.trim()
      : scopePartialEnglish(verse.english.trim(), sliceWords, totalWords, verseWordStart, allArabicWords);
    return [{
      id: `${segment.surah}:${segment.ayah}:${segment.start.toFixed(2)}:whole-ayah-fallback`,
      surah: segment.surah,
      ayah: segment.ayah,
      start: Math.max(0, Number(segment.start.toFixed(3))),
      end: Math.max(segment.start + 0.25, Number(segment.end.toFixed(3))),
      arabic: sliceWords.join(' '),
      english,
      confidence: segment.confidence,
      source: segment.source,
      isAyahEnd: reachesEnd,
      verseWordStart,
      verseWordEnd,
      englishCharStart: 0,
      englishCharEnd: english.length,
      audioRecoveredFromSpeechInterval: true,
    }];
  }

  const pauseIndices = detectPauseIndices(verseWordStart, segment.wordTimings, sliceWords.length);
  const durationSec = Math.max(0, (segment.end ?? 0) - (segment.start ?? 0));
  const shouldSplit = shouldSplitAyahPhrase(sliceWords, verse.english, durationSec, pauseIndices, maxArabicWidthPx, arabicFontSizePx);
  let chunks = (shouldSplit || pauseIndices.size > 0)
    ? chunkArabicPhraseIndices(sliceWords, pauseIndices, shouldSplit, maxArabicWidthPx, arabicFontSizePx)
    : [{ startIdx: 0, endIdx: sliceWords.length - 1 }];

  // Do not place a caption boundary inside Arabic construct heads or verb+subject/prepositional complements.
  chunks = mergeUnsafeArabicConstructBoundaries(chunks, sliceWords);

  let englishChunks: string[] | null = null;
  let lastAlignmentError: unknown;

  if (deferEnglishAlignment) {
    // Production uses one semantic, canonical-translation alignment pass after
    // all Arabic phrase boundaries (including reciter pauses) have been fixed.
    // No proportional English slicing is performed here.
    englishChunks = chunks.map(() => '');
  } else if (chunks.length === 1 && verseWordStart === 0 && reachesEnd) {
    englishChunks = [verse.english.trim()];
  } else {
    // Local deterministic mode remains available for unit tests and offline tooling.
    const scopedEn = scopePartialEnglish(verse.english.trim(), sliceWords, totalWords, verseWordStart, allArabicWords);
    const preChunkTokens = chunks.map((c) => extractTokensAndSkeletons(sliceWords.slice(c.startIdx, c.endIdx + 1).join(' ')));
    const availableUnits = extractEnglishClauseUnits(scopedEn, chunks.length, preChunkTokens);
    while (chunks.length > 1 && chunks.length > availableUnits.length) {
      let bestMergeIdx = 0;
      let bestCost = Number.POSITIVE_INFINITY;
      for (let i = 0; i < chunks.length - 1; i++) {
        const mergedLen = chunks[i + 1].endIdx - chunks[i].startIdx + 1;
        const bScore = boundaryScore(sliceWords, chunks[i].endIdx, pauseIndices);
        const boundaryWaqfPenalty = WAQF_MARK_RE.test(sliceWords[chunks[i].endIdx] || '') ? 40 : 0;
        const cost = mergedLen + Math.max(0, bScore) * 0.8 + boundaryWaqfPenalty;
        if (cost < bestCost) { bestCost = cost; bestMergeIdx = i; }
      }
      chunks = [
        ...chunks.slice(0, bestMergeIdx),
        { startIdx: chunks[bestMergeIdx].startIdx, endIdx: chunks[bestMergeIdx + 1].endIdx },
        ...chunks.slice(bestMergeIdx + 2),
      ];
    }

    // Local alignment remains a conservative offline fallback. Production does
    // not rely on its proportional DP for phrase-to-translation semantics.
    while (chunks.length >= 1 && !englishChunks) {
      try {
        englishChunks = alignEnglishToArabicChunks(verse.english, sliceWords, chunks, totalWords, verseWordStart, allArabicWords);
        break;
      } catch (error) {
        lastAlignmentError = error;
        if (chunks.length <= 1) break;
        const message = error instanceof Error ? error.message : String(error);
        let mergeStart = -1;
        let mergeEnd = -1;
        const anchorMismatch = message.match(/anchor "[^"]+" misaligned between phrase (\d+) and (\d+)/);
        const pairMismatch = message.match(/phrase (\d+) and (\d+)/);
        const bracketMismatch = message.match(/unbalanced brackets in phrase (\d+)/);
        if (anchorMismatch) {
          const a = Math.max(0, Math.min(chunks.length - 1, Number(anchorMismatch[1])));
          const b = Math.max(0, Math.min(chunks.length - 1, Number(anchorMismatch[2])));
          if (a !== b) { mergeStart = Math.min(a, b); mergeEnd = Math.max(a, b); }
        } else if (pairMismatch) {
          const a = Math.max(0, Math.min(chunks.length - 1, Number(pairMismatch[1])));
          const b = Math.max(0, Math.min(chunks.length - 1, Number(pairMismatch[2])));
          if (a !== b) { mergeStart = Math.min(a, b); mergeEnd = Math.max(a, b); }
        } else if (bracketMismatch) {
          const at = Math.max(0, Math.min(chunks.length - 1, Number(bracketMismatch[1])));
          if (at < chunks.length - 1) { mergeStart = at; mergeEnd = at + 1; }
          else { mergeStart = at - 1; mergeEnd = at; }
        }
        if (mergeStart < 0 || mergeEnd <= mergeStart) {
          let bestCost = Number.POSITIVE_INFINITY;
          for (let i = 0; i < chunks.length - 1; i++) {
            const combinedWords = chunks[i + 1].endIdx - chunks[i].startIdx + 1;
            const hasWaqf = WAQF_MARK_RE.test(sliceWords[chunks[i].endIdx] || '');
            const cost = combinedWords + (hasWaqf ? 80 : 0);
            if (cost < bestCost) { bestCost = cost; mergeStart = i; mergeEnd = i + 1; }
          }
        }
        if (mergeStart >= 0 && mergeEnd > mergeStart) {
          chunks = [
            ...chunks.slice(0, mergeStart),
            { startIdx: chunks[mergeStart].startIdx, endIdx: chunks[mergeEnd].endIdx },
            ...chunks.slice(mergeEnd + 1),
          ];
        } else break;
      }
    }

    if (!englishChunks) {
      const isPartial = verseWordStart > 0 || verseWordEnd < totalWords - 1;
      if (isPartial) {
        throw new Error(`Cannot safely subtitle partial Ayah ${segment.surah}:${segment.ayah}: ${lastAlignmentError instanceof Error ? lastAlignmentError.message : String(lastAlignmentError || 'English phrase alignment failed')}`);
      }
      chunks = [{ startIdx: 0, endIdx: sliceWords.length - 1 }];
      englishChunks = [verse.english.trim()];
      console.warn(`[QuranPhrases] Keeping ${segment.surah}:${segment.ayah} as one complete phrase because local semantic alignment remained unverified.`);
    }
  }
  const resolvedEnglishList = chunks.map((_, i) => {
    const piece = (englishChunks[i] || '').trim();
    if (!piece && !deferEnglishAlignment) {
      throw new Error(`Empty English alignment slice for ${segment.surah}:${segment.ayah} chunk ${i + 1}`);
    }
    return piece;
  });
  const charSpans = computeEnglishCharSpans(resolvedEnglishList, verse.english);
  const timings = assignPhraseTimings(
    segment.start,
    segment.end,
    verseWordStart,
    segment.wordTimings,
    chunks,
    sliceWords,
    segment.recitedWords,
    verse.tokens,
    speechIntervals,
  );

  return chunks.map((chunk, i) => {
    const pStartPos = verseWordStart + chunk.startIdx;
    const pEndPos = verseWordStart + chunk.endIdx;
    const sliceTimings = segment.wordTimings?.filter((h) => h.versePos >= pStartPos && h.versePos <= pEndPos);
    const uncertainSub = sliceTimings
      ? sliceTimings.filter((h) => h.lowConfidence).map((h) => h.versePos)
      : undefined;
    return {
      id: `${segment.surah}:${segment.ayah}:${timings[i].start.toFixed(2)}:p${i + 1}`,
      surah: segment.surah,
      ayah: segment.ayah,
      start: timings[i].start,
      end: timings[i].end,
      arabic: sliceWords.slice(chunk.startIdx, chunk.endIdx + 1).join(' '),
      english: resolvedEnglishList[i],
      confidence: segment.confidence,
      source: segment.source,
      isAyahEnd: reachesEnd && i === chunks.length - 1,
      verseWordStart: pStartPos,
      verseWordEnd: pEndPos,
      englishCharStart: charSpans[i].englishCharStart,
      englishCharEnd: charSpans[i].englishCharEnd,
      audioRecoveredFromSpeechInterval: segment.audioRecoveredFromSpeechInterval,
      alignmentProvider: segment.alignmentProvider,
      alignmentConfidence: segment.alignmentConfidence,
      wordTimings: sliceTimings?.length ? sliceTimings : undefined,
      uncertainWordIndices: uncertainSub?.length ? uncertainSub : undefined,
    };
  });
}

export async function segmentAyahsIntoPhrases(
  segments: QuranAyahSegment[],
  index: QuranIndex,
  options: {
    useGemini?: boolean;
    speechIntervals?: Array<{ start: number; end: number }>;
    translationAligner?: PhraseTranslationAligner;
    renderWidth?: number;
    renderHeight?: number;
    arabicFontSizePx?: number;
  } = {},
): Promise<QuranAyahSegment[]> {
  const safeFrame = getTikTokSafeFrame(options.renderWidth ?? 1080, options.renderHeight ?? 1920);
  const arabicFontSizePx = options.arabicFontSizePx ?? 54;
  const maxArabicWidthPx = options.arabicFontSizePx
    ? Math.round(safeFrame.maxContentWidth * 0.96)
    : Math.round(safeFrame.maxContentWidth * 1.12);
  const out: QuranAyahSegment[] = [];
  const occurrenceGroups: Array<{
    id: string;
    start: number;
    end: number;
    verse: QuranVerse;
    isPartial: boolean;
    verseWordStart: number;
    sourceSegment: QuranAyahSegment;
  }> = [];

  for (const segment of segments) {
    const verse = index.byRef.get(`${segment.surah}:${segment.ayah}`);
    if (!verse) continue;
    const isWholeAyahFallback = Boolean(
      segment.audioRecoveredFromSpeechInterval && (!segment.wordTimings || !segment.wordTimings.length),
    );
    const start = out.length;
    const defer = Boolean(options.translationAligner) && !isWholeAyahFallback;
    out.push(...splitAyahOccurrenceDeterministic(segment, verse, options.speechIntervals, defer, maxArabicWidthPx, arabicFontSizePx));
    if (isWholeAyahFallback) continue;
    const end = out.length;
    const totalWords = getDisplayArabicWords(verse.arabic).length;
    const wordStart = out[start]?.verseWordStart ?? 0;
    const wordEnd = out[end - 1]?.verseWordEnd ?? totalWords - 1;
    occurrenceGroups.push({
      id: `${segment.surah}:${segment.ayah}:${Number(segment.start).toFixed(3)}:${start}`,
      start,
      end,
      verse,
      isPartial: wordStart > 0 || wordEnd < totalWords - 1,
      verseWordStart: wordStart,
      sourceSegment: segment,
    });
  }

  if (options.translationAligner && occurrenceGroups.length) {
    const requests: PhraseTranslationAlignmentRequest[] = occurrenceGroups.map((group) => ({
      id: group.id,
      surah: group.verse.surah,
      ayah: group.verse.ayah,
      canonicalArabic: group.verse.arabic,
      canonicalEnglish: group.verse.english,
      isPartial: group.isPartial,
      phrases: out.slice(group.start, group.end).map((phrase) => ({
        id: phrase.id,
        arabic: phrase.arabic,
        verseWordStart: phrase.verseWordStart ?? 0,
        verseWordEnd: phrase.verseWordEnd ?? 0,
      })),
    }));
    let alignmentResults: PhraseTranslationAlignmentResult[] = [];
    try {
      alignmentResults = await options.translationAligner(requests);
    } catch (err) {
      console.warn('[QuranPhrases] External translation aligner unavailable; using deterministic canonical English alignment:', err instanceof Error ? err.message : String(err));
      alignmentResults = [];
    }
    const resultById = new Map(alignmentResults.map((result) => [result.id, result]));

    // Process from last occurrence to first so fallback merges do not shift earlier indices.
    for (const group of [...occurrenceGroups].reverse()) {
      const phraseGroup = out.slice(group.start, group.end);
      try {
        const result = resultById.get(group.id);
        if (!result || result.ranges.length !== phraseGroup.length) {
          throw new Error('The semantic alignment response did not include exactly one range per Arabic phrase.');
        }
        const initialEnglishParts = sliceCanonicalEnglishByTokenRanges(
          group.verse.english,
          result.ranges,
          group.isPartial,
        );
        let resolvedEnglishParts = [...initialEnglishParts];
        let resolvedPhrases = [...phraseGroup];
        let check = validateVersePhraseList(
          resolvedPhrases.map((phrase, i) => ({ arabic: phrase.arabic, english: resolvedEnglishParts[i] })),
          group.verse.english,
          { isPartial: group.isPartial, fullArabic: group.verse.arabic, verseWordStart: group.verseWordStart },
        );
        let repairAttempts = 0;
        let didRepair = false;
        const repartitionedBounds = new Set<string>();

        // Repair a semantic boundary locally whenever the validator identifies
        // the two phrase owners involved:
        // 1. If merging the implicated phrases would produce an oversized caption
        //    (e.g., >= 14 English words or > 1-line Arabic width) OR the
        //    error is a dangling coordinating conjunction, first try locally
        //    repartitioning the canonical English across those existing Arabic chunks.
        // 2. Otherwise (or if local repartition cannot validate), merge only that
        //    adjacent range while preserving all unaffected captions.
        while (!check.ok && resolvedPhrases.length > 1 && repairAttempts < phraseGroup.length + 2) {
          repairAttempts++;
          const reason = check.reason || '';
          const pairMatch = reason.match(/phrase (\d+) and (\d+)/);
          let mergeStart = -1;
          let mergeEnd = -1;
          if (pairMatch) {
            mergeStart = Math.max(0, Math.min(resolvedPhrases.length - 1, Number(pairMatch[1])));
            mergeEnd = Math.max(0, Math.min(resolvedPhrases.length - 1, Number(pairMatch[2])));
            if (mergeStart > mergeEnd) [mergeStart, mergeEnd] = [mergeEnd, mergeStart];
          } else {
            const indexMatch = reason.match(/phrase (\d+)/);
            if (indexMatch && /unbalanced brackets|orphaned trailing bracketed clarifier/.test(reason)) {
              const at = Math.max(0, Math.min(resolvedPhrases.length - 1, Number(indexMatch[1])));
              if (/orphaned trailing/.test(reason) && at > 0) {
                mergeStart = at - 1;
                mergeEnd = at;
              } else if (at < resolvedPhrases.length - 1) {
                mergeStart = at;
                mergeEnd = at + 1;
              } else if (at > 0) {
                mergeStart = at - 1;
                mergeEnd = at;
              }
            }
          }
          if (mergeStart < 0 || mergeEnd <= mergeStart) break;

          const spansBeforeMerge = computeEnglishCharSpans(resolvedEnglishParts, group.verse.english);
          const normalizedCanonicalEnglish = group.verse.english.replace(/\s+/g, ' ').trim();
          const mergedEnglish = normalizedCanonicalEnglish.slice(
            spansBeforeMerge[mergeStart].englishCharStart,
            spansBeforeMerge[mergeEnd].englishCharEnd,
          );
          const combinedArabic = resolvedPhrases.slice(mergeStart, mergeEnd + 1).map((p) => p.arabic).join(' ');
          const combinedBaseChars = countArabicBaseChars(combinedArabic);
          const mergedEnWords = mergedEnglish.split(/\s+/).filter(Boolean).length;
          const isDanglingShift = /dangling coordinating conjunction/.test(reason);
          const mergedWouldBeOversized =
            mergedEnWords >= 14
            || combinedBaseChars > 38
            || estimateArabicWidthPx(combinedArabic, 54) > maxArabicWidthPx;

          const boundKey = `${mergeStart}:${mergeEnd}:${resolvedPhrases.length}`;
          if ((isDanglingShift || mergedWouldBeOversized) && !repartitionedBounds.has(boundKey)) {
            repartitionedBounds.add(boundKey);
            const subWords: string[] = [];
            const subChunks: PhraseRange[] = [];
            for (let idx = mergeStart; idx <= mergeEnd; idx++) {
              const words = getDisplayArabicWords(resolvedPhrases[idx].arabic);
              const startIdx = subWords.length;
              subWords.push(...words);
              subChunks.push({ startIdx, endIdx: subWords.length - 1 });
            }
            try {
              const repartitioned = alignEnglishToArabicChunks(
                mergedEnglish,
                subWords,
                subChunks,
                subWords.length,
                0,
              );
              if (repartitioned.length === subChunks.length) {
                const candidateEnglish = [
                  ...resolvedEnglishParts.slice(0, mergeStart),
                  ...repartitioned,
                  ...resolvedEnglishParts.slice(mergeEnd + 1),
                ];
                const candidateCheck = validateVersePhraseList(
                  resolvedPhrases.map((phrase, i) => ({ arabic: phrase.arabic, english: candidateEnglish[i] })),
                  group.verse.english,
                  { isPartial: group.isPartial, fullArabic: group.verse.arabic, verseWordStart: group.verseWordStart },
                );
                if (candidateCheck.ok || candidateCheck.reason !== check.reason) {
                  resolvedEnglishParts = candidateEnglish;
                  check = candidateCheck;
                  didRepair = true;
                  continue;
                }
              }
            } catch {
              // Fall through cleanly to adjacent-pair merge when sub-chunks cannot split safely.
            }
          }

          const first = resolvedPhrases[mergeStart];
          const last = resolvedPhrases[mergeEnd];
          const mergedWordTimings = resolvedPhrases
            .slice(mergeStart, mergeEnd + 1)
            .flatMap((phrase) => phrase.wordTimings || []);
          const mergedUncertain = resolvedPhrases
            .slice(mergeStart, mergeEnd + 1)
            .flatMap((phrase) => phrase.uncertainWordIndices || []);
          const mergedPhrase: QuranAyahSegment = {
            ...first,
            id: `${group.verse.surah}:${group.verse.ayah}:${first.start.toFixed(2)}:semantic-merge-${repairAttempts}`,
            end: last.end,
            arabic: combinedArabic,
            english: mergedEnglish,
            isAyahEnd: last.isAyahEnd,
            verseWordEnd: last.verseWordEnd,
            englishCharStart: spansBeforeMerge[mergeStart].englishCharStart,
            englishCharEnd: spansBeforeMerge[mergeEnd].englishCharEnd,
            wordTimings: mergedWordTimings.length ? mergedWordTimings : undefined,
            uncertainWordIndices: mergedUncertain.length ? mergedUncertain : undefined,
            audioRecoveredFromSpeechInterval: resolvedPhrases.slice(mergeStart, mergeEnd + 1).some((phrase) => phrase.audioRecoveredFromSpeechInterval),
          };
          resolvedPhrases.splice(mergeStart, mergeEnd - mergeStart + 1, mergedPhrase);
          resolvedEnglishParts.splice(mergeStart, mergeEnd - mergeStart + 1, mergedEnglish);
          didRepair = true;
          check = validateVersePhraseList(
            resolvedPhrases.map((phrase, i) => ({ arabic: phrase.arabic, english: resolvedEnglishParts[i] })),
            group.verse.english,
            { isPartial: group.isPartial, fullArabic: group.verse.arabic, verseWordStart: group.verseWordStart },
          );
        }

        if (!check.ok) throw new Error(check.reason || 'Semantic phrase alignment did not pass deterministic checks.');

        const spans = computeEnglishCharSpans(resolvedEnglishParts, group.verse.english);
        const normFullEnglish = group.verse.english.replace(/\s+/g, ' ').trim();
        for (let i = 0; i < resolvedPhrases.length; i++) {
          resolvedPhrases[i].english = resolvedEnglishParts[i];
          resolvedPhrases[i].englishCharStart = spans[i].englishCharStart;
          resolvedPhrases[i].englishCharEnd = spans[i].englishCharEnd;
        }

        // If verified word timings produce an overly short flash-frame phrase (< 0.55s) or an unreadable
        // high-word-density flash within a multi-phrase Ayah, merge with its shorter neighbor rather than shifting word timestamps.
        const MIN_COMFORTABLE_PHRASE_SEC = 0.55;
        const hasRealWordTimings = Boolean(group.sourceSegment.wordTimings && group.sourceSegment.wordTimings.length > 0);
        const totalGroupAudioDur = resolvedPhrases.length
          ? resolvedPhrases[resolvedPhrases.length - 1].end - resolvedPhrases[0].start
          : 0;
        let mergedShortPhrase = false;
        while (hasRealWordTimings && resolvedPhrases.length > 1 && totalGroupAudioDur >= 0.85) {
          const shortIdx = resolvedPhrases.findIndex((p) => {
            const dur = p.end - p.start;
            if (dur < MIN_COMFORTABLE_PHRASE_SEC) return true;
            const enWc = p.english.trim().split(/\s+/).filter(Boolean).length;
            return enWc >= 10 && dur < Math.min(1.6, enWc * 0.14) && dur < totalGroupAudioDur * 0.35;
          });
          if (shortIdx < 0) break;
          const prevCand = shortIdx > 0 ? shortIdx - 1 : -1;
          const nextCand = shortIdx < resolvedPhrases.length - 1 ? shortIdx + 1 : -1;
          const canMergePair = (idxA: number, idxB: number): boolean => {
            const curDur = resolvedPhrases[shortIdx].end - resolvedPhrases[shortIdx].start;
            if (curDur < MIN_COMFORTABLE_PHRASE_SEC) return true;
            const combinedAr = `${resolvedPhrases[idxA].arabic} ${resolvedPhrases[idxB].arabic}`.replace(/\s+/g, ' ').trim();
            return countArabicBaseChars(combinedAr) <= 40 && estimateArabicWidthPx(combinedAr, 54) <= maxArabicWidthPx;
          };
          let mergeA = -1;
          let mergeB = -1;
          const prevOk = prevCand >= 0 && canMergePair(prevCand, shortIdx);
          const nextOk = nextCand >= 0 && canMergePair(shortIdx, nextCand);
          if (prevOk && nextOk) {
            const prevDur = resolvedPhrases[prevCand].end - resolvedPhrases[prevCand].start;
            const nextDur = resolvedPhrases[nextCand].end - resolvedPhrases[nextCand].start;
            if (prevDur <= nextDur) {
              mergeA = prevCand;
              mergeB = shortIdx;
            } else {
              mergeA = shortIdx;
              mergeB = nextCand;
            }
          } else if (prevOk) {
            mergeA = prevCand;
            mergeB = shortIdx;
          } else if (nextOk) {
            mergeA = shortIdx;
            mergeB = nextCand;
          } else break;

          const first = resolvedPhrases[mergeA];
          const second = resolvedPhrases[mergeB];
          const mergedAr = `${first.arabic} ${second.arabic}`.replace(/\s+/g, ' ').trim();
          const mergedEn = normFullEnglish.slice(first.englishCharStart ?? 0, second.englishCharEnd ?? first.english.length).trim()
            || `${first.english} ${second.english}`.replace(/\s+/g, ' ').trim();
          const combinedTimings = [...(first.wordTimings || []), ...(second.wordTimings || [])];
          const combinedUncertain = [...(first.uncertainWordIndices || []), ...(second.uncertainWordIndices || [])];
          const mergedPhrase: QuranAyahSegment = {
            ...first,
            id: `${group.verse.surah}:${group.verse.ayah}:${first.start.toFixed(2)}:short-merge`,
            end: second.end,
            arabic: mergedAr,
            english: mergedEn,
            isAyahEnd: second.isAyahEnd,
            verseWordEnd: second.verseWordEnd,
            englishCharStart: first.englishCharStart,
            englishCharEnd: second.englishCharEnd,
            wordTimings: combinedTimings.length ? combinedTimings : undefined,
            uncertainWordIndices: combinedUncertain.length ? combinedUncertain : undefined,
            audioRecoveredFromSpeechInterval: Boolean(first.audioRecoveredFromSpeechInterval || second.audioRecoveredFromSpeechInterval),
          };
          resolvedPhrases.splice(mergeA, 2, mergedPhrase);
          mergedShortPhrase = true;
        }

        if (didRepair || mergedShortPhrase) {
          out.splice(group.start, group.end - group.start, ...resolvedPhrases);
          if (didRepair) {
            console.warn(`[QuranPhrases] ${group.verse.surah}:${group.verse.ayah}: repaired phrase alignment locally; retained ${resolvedPhrases.length} verified caption(s).`);
          }
        }
      } catch (error) {
        // Attempt verified deterministic recovery (including partial recitations) before giving up or falling back.
        let recoveredPhrases: QuranAyahSegment[] | null = null;
        try {
          const candidate = splitAyahOccurrenceDeterministic(
            group.sourceSegment,
            group.verse,
            options.speechIntervals,
            false,
            maxArabicWidthPx,
          );
          if (candidate.length >= 1) {
            const recoveredCheck = validateVersePhraseList(
              candidate.map((phrase) => ({ arabic: phrase.arabic, english: phrase.english })),
              group.verse.english,
              { isPartial: group.isPartial, fullArabic: group.verse.arabic, verseWordStart: group.verseWordStart },
            );
            if (recoveredCheck.ok) {
              recoveredPhrases = candidate;
            }
          }
        } catch {
          recoveredPhrases = null;
        }
        if (recoveredPhrases) {
          out.splice(group.start, group.end - group.start, ...recoveredPhrases);
          console.warn(`[QuranPhrases] ${group.verse.surah}:${group.verse.ayah}: recovered ${recoveredPhrases.length} verified phrase caption(s) locally after AI alignment failure (${error instanceof Error ? error.message : String(error)}).`);
          continue;
        }
        if (group.isPartial) {
          throw new Error(
            `Could not safely align the partial recitation of ${group.verse.surah}:${group.verse.ayah}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        // Final safe fallback: keep the complete canonical translation with the complete Ayah.
        const first = phraseGroup[0];
        const last = phraseGroup[phraseGroup.length - 1];
        const combinedTimings = phraseGroup.flatMap((p) => p.wordTimings || []);
        const combinedUncertain = phraseGroup.flatMap((p) => p.uncertainWordIndices || []);
        const merged: QuranAyahSegment = {
          ...first,
          id: `${group.verse.surah}:${group.verse.ayah}:${first.start.toFixed(2)}:semantic-fallback`,
          end: last.end,
          arabic: phraseGroup.map((phrase) => phrase.arabic).join(' '),
          english: group.verse.english.trim(),
          isAyahEnd: last.isAyahEnd,
          verseWordStart: first.verseWordStart,
          verseWordEnd: last.verseWordEnd,
          englishCharStart: 0,
          englishCharEnd: group.verse.english.trim().length,
          wordTimings: combinedTimings.length ? combinedTimings : undefined,
          uncertainWordIndices: combinedUncertain.length ? combinedUncertain : undefined,
        };
        out.splice(group.start, group.end - group.start, merged);
        console.warn(`[QuranPhrases] ${group.verse.surah}:${group.verse.ayah}: phrase alignment was uncertain; kept the complete Ayah and canonical translation together.`);
      }
    }
  }

  out.sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 0; i < out.length - 1; i++) {
    const gap = out[i + 1].start - out[i].end;
    if (out[i].end > out[i + 1].start) {
      out[i].end = Math.max(out[i].start + 0.04, Number(out[i + 1].start.toFixed(3)));
    } else if (gap > 0 && gap <= 0.05) {
      // Snap only sub-2-frame micro-gaps so continuous connected speech has zero blank frames;
      // genuine pauses (> 50ms) remain cleanly separated.
      out[i].end = Number(out[i + 1].start.toFixed(3));
    }
  }
  return out;
}
