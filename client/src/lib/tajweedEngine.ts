export type SiteClass =
  | 'vowel_sub'
  | 'vowel_del'
  | 'vowel_ins'
  | 'short_to_long'
  | 'long_to_short'
  | 'cons_sub'
  | 'cons_del'
  | 'insertion';

export type EnginePreset = 'strict' | 'balanced' | 'sensitive' | 'very_sensitive';
export type WordPreset = 'strict' | 'general' | 'beginner';

export interface EngineHeadData {
  frames: number;
  classes: number;
  values: Float32Array | number[];
}

export interface EngineHeadsMap {
  log_probs: EngineHeadData;
  inter1_log_probs: EngineHeadData;
  timing_log_probs: EngineHeadData;
  attr_qalqalah?: EngineHeadData | null;
  gem?: EngineHeadData | null;
}

export interface LengtheningEntry {
  unit: number;
  class: 'fixed2' | 'muttasil' | 'free' | 'lazim' | string;
  scoring: number[];
}

export interface EngineInput {
  units: number[];
  words: number[];
  lengthening?: LengtheningEntry[];
  geminate?: number[];
}

export interface SiteAlternativeResult {
  alternative: number[];
  label: string;
  llr_log_probs: number;
  llr_inter1: number;
  fused: number;
}

export interface SiteResult {
  i: number;
  window: number[];
  word: number;
  classes: Record<string, SiteAlternativeResult>;
  flagged: Record<EnginePreset, { classes: string[]; site_class: string | null }>;
}

export interface WordResult {
  word: number;
  fused: number;
  label: string;
  class: string;
  flagged: Record<WordPreset, boolean>;
}

export interface MaddItemResult {
  i: number;
  class: string;
  scoring: number[];
  aared_at_stop: boolean;
  ratio: number | null;
  count: Record<'strict' | 'balanced', number | null>;
  flagged: Record<'strict' | 'balanced', boolean>;
}

export interface MaddResult {
  short_vowel_median_frames: number | null;
  items: MaddItemResult[];
}

export interface QalqalahItemResult {
  i: number;
  p_burst: number | null;
  flagged: Record<'strict' | 'balanced', boolean>;
}

export interface GeminationItemResult {
  i: number;
  p_held: number | null;
  flagged: Record<'strict' | 'balanced', boolean>;
}

export interface EngineResult {
  path: number[];
  path_word: number[];
  sites: SiteResult[];
  words: WordResult[];
  spans: Array<[number, number, number]>;
  madd: MaddResult;
  qalqalah: QalqalahItemResult[];
  gemination: GeminationItemResult[];
  must_flag: Record<EnginePreset, Array<[number, string]>>;
}

export interface EvaluateTakeOptions {
  heads: EngineHeadsMap;
  calibration: Record<string, any> | string;
  context: string;
  input: EngineInput;
  preset?: EnginePreset;
  wordPreset?: WordPreset;
  optIn?: string[];
  tokenNames?: readonly string[];
}

const DEFAULT_TOKEN_NAMES = [
  '<blk>', '|',
  'ء', 'ب', 'ت', 'ث', 'ج', 'ح', 'خ', 'د', 'ذ', 'ر', 'ز', 'س', 'ش', 'ص',
  'ض', 'ط', 'ظ', 'ع', 'غ', 'ف', 'ق', 'ك', 'ل', 'م', 'ن', 'ه', 'و', 'ي',
  'N', 'a', 'i', 'u', 'aa', 'ii', 'uu', 'F',
] as const;

const ENGINE_PRESETS: readonly EnginePreset[] = ['strict', 'balanced', 'sensitive', 'very_sensitive'];
const WORD_PRESETS: readonly WordPreset[] = ['strict', 'general', 'beginner'];
const MADD_PRESETS: readonly ('strict' | 'balanced')[] = ['strict', 'balanced'];
const QALQALAH_IDS = new Set([3, 6, 9, 17, 22]);
const NEG_INF = Number.NEGATIVE_INFINITY;

function isConsonant(id: number): boolean {
  return id >= 2 && id <= 29;
}

function isConsonantOrIkhfa(id: number): boolean {
  return id >= 2 && id <= 30;
}

function isVowel(id: number): boolean {
  return id >= 31 && id <= 36;
}

function isShortVowel(id: number): boolean {
  return id >= 31 && id <= 33;
}

function logAddExp(a: number, b: number): number {
  if (a === NEG_INF) return b;
  if (b === NEG_INF) return a;
  if (a > b) return a + Math.log1p(Math.exp(b - a));
  return b + Math.log1p(Math.exp(a - b));
}

function logAddExp3(a: number, b: number, c: number): number {
  return logAddExp(logAddExp(a, b), c);
}

function prepareHeadA(head: EngineHeadData): Float64Array {
  const { frames, classes, values } = head;
  const out = new Float64Array(frames * classes);
  for (let i = 0; i < frames * classes; i++) {
    out[i] = values[i];
  }
  return out;
}

function prepareHeadB(head: EngineHeadData): Float64Array {
  const { frames, classes, values } = head;
  const out = new Float64Array(frames * classes);
  for (let t = 0; t < frames; t++) {
    const base = t * classes;
    for (let c = 0; c < classes; c++) {
      out[base + c] = values[base + c];
    }
    out[base] = logAddExp(values[base], values[base + 1]);
    out[base + 1] = NEG_INF;
  }
  return out;
}

export function fullCtcForward(
  H: Float64Array,
  T: number,
  C: number,
  S: readonly number[],
): number {
  const L = S.length;
  const U = 2 * L + 1;
  let prev = new Float64Array(U).fill(NEG_INF);
  let cur = new Float64Array(U).fill(NEG_INF);

  prev[0] = H[0];
  if (L > 0) prev[1] = H[S[0]];

  for (let t = 1; t < T; t++) {
    const row = t * C;
    cur.fill(NEG_INF);
    for (let u = 0; u < U; u++) {
      let acc = prev[u];
      if (u >= 1) acc = logAddExp(acc, prev[u - 1]);
      if ((u & 1) === 1 && u >= 3) {
        const k = (u - 1) >> 1;
        if (S[k] !== S[k - 1]) {
          acc = logAddExp(acc, prev[u - 2]);
        }
      }
      const tokenId = (u & 1) === 0 ? 0 : S[(u - 1) >> 1];
      cur[u] = acc + H[row + tokenId];
    }
    const tmp = prev;
    prev = cur;
    cur = tmp;
  }

  return L > 0 ? logAddExp(prev[U - 1], prev[U - 2]) : prev[0];
}

interface ForwardBackwardCache {
  T: number;
  C: number;
  L: number;
  U: number;
  P: readonly number[];
  H: Float64Array;
  alpha: Float64Array; // [T * U]
  beta: Float64Array;  // [T * U]
  ll: number;
}

function buildForwardBackwardCache(H: Float64Array, T: number, C: number, P: readonly number[]): ForwardBackwardCache {
  const L = P.length;
  const U = 2 * L + 1;
  const alpha = new Float64Array(T * U).fill(NEG_INF);
  const beta = new Float64Array(T * U).fill(NEG_INF);

  alpha[0] = H[0];
  if (L > 0) alpha[1] = H[P[0]];

  for (let t = 1; t < T; t++) {
    const hRow = t * C;
    const prevRow = (t - 1) * U;
    const curRow = t * U;
    for (let u = 0; u < U; u++) {
      let acc = alpha[prevRow + u];
      if (u >= 1) acc = logAddExp(acc, alpha[prevRow + u - 1]);
      if ((u & 1) === 1 && u >= 3) {
        const k = (u - 1) >> 1;
        if (P[k] !== P[k - 1]) {
          acc = logAddExp(acc, alpha[prevRow + u - 2]);
        }
      }
      const tokenId = (u & 1) === 0 ? 0 : P[(u - 1) >> 1];
      alpha[curRow + u] = acc + H[hRow + tokenId];
    }
  }

  const lastRow = (T - 1) * U;
  const ll = L > 0 ? logAddExp(alpha[lastRow + U - 1], alpha[lastRow + U - 2]) : alpha[lastRow];

  beta[lastRow + U - 1] = 0;
  if (L > 0) beta[lastRow + U - 2] = 0;

  for (let t = T - 2; t >= 0; t--) {
    const hNextRow = (t + 1) * C;
    const curRow = t * U;
    const nextRow = (t + 1) * U;
    for (let u = 0; u < U; u++) {
      const tokU = (u & 1) === 0 ? 0 : P[(u - 1) >> 1];
      let acc = H[hNextRow + tokU] + beta[nextRow + u];
      if (u + 1 < U) {
        const tokV1 = ((u + 1) & 1) === 0 ? 0 : P[u >> 1];
        acc = logAddExp(acc, H[hNextRow + tokV1] + beta[nextRow + u + 1]);
      }
      if ((u & 1) === 1 && u + 2 < U) {
        const k = (u - 1) >> 1;
        if (P[k + 1] !== P[k]) {
          acc = logAddExp(acc, H[hNextRow + P[k + 1]] + beta[nextRow + u + 2]);
        }
      }
      beta[curRow + u] = acc;
    }
  }

  return { T, C, L, U, P, H, alpha, beta, ll };
}

/**
 * Exact full-sequence CTC log-likelihood for replacing P[wStart..wEnd-1] with W,
 * reusing prefix alpha and suffix beta of P without touching frames outside [0..T-1].
 */
function windowAlternativeLL(
  cache: ForwardBackwardCache,
  wStart: number,
  wEnd: number,
  W: readonly number[],
): number {
  const { T, C, L, U, P, H, alpha, beta } = cache;
  const K = W.length;
  const prefixUnitState = 2 * wStart - 1; // valid when wStart > 0
  const suffixBlankState = 2 * wEnd;      // always valid (<= 2*L)
  const suffixUnitState = 2 * wEnd + 1;   // valid when wEnd < L

  if (K === 0) {
    let total = NEG_INF;
    if (wStart === 0) {
      total = logAddExp(total, H[0] + beta[suffixBlankState]);
      if (wEnd < L) {
        total = logAddExp(total, H[P[wEnd]] + beta[suffixUnitState]);
      }
      return total;
    }
    // Path stays in prefix until transitioning to suffixBlankState or skipping directly to suffixUnitState
    for (let t = 0; t < T; t++) {
      const aPrev = t > 0 ? alpha[(t - 1) * U + prefixUnitState] : NEG_INF;
      if (aPrev !== NEG_INF) {
        total = logAddExp(total, aPrev + H[t * C] + beta[t * U + suffixBlankState]);
      }
      if (wEnd < L && P[wStart - 1] !== P[wEnd] && t < T - 1) {
        const aCur = alpha[t * U + prefixUnitState];
        if (aCur !== NEG_INF) {
          total = logAddExp(total, aCur + H[(t + 1) * C + P[wEnd]] + beta[(t + 1) * U + suffixUnitState]);
        }
      }
    }
    if (wEnd === L) {
      total = logAddExp(total, alpha[(T - 1) * U + prefixUnitState]);
    }
    return total;
  }

  // Non-empty window W[0..K-1]: window states are [bL, W[0], b1, W[1], ..., W[K-1]] (length 2*K).
  // Suffix starts at bR (= suffixBlankState in P) and P[wEnd] (= suffixUnitState in P).
  const M = 2 * K;
  let prev = new Float64Array(M).fill(NEG_INF);
  let cur = new Float64Array(M).fill(NEG_INF);
  let total = NEG_INF;

  if (wStart === 0) {
    prev[0] = H[0];
    prev[1] = H[W[0]];
  }

  // Helper to account for paths exiting W[K-1] into suffix at frame t=0 (when T === 1)
  if (T === 1) {
    if (wEnd === L) {
      total = logAddExp(total, prev[M - 1]);
    }
    return total;
  }

  for (let t = 1; t < T; t++) {
    const hRow = t * C;
    const prevAlphaRow = (t - 1) * U;
    const aPrefixUnit = wStart > 0 ? alpha[prevAlphaRow + prefixUnitState] : NEG_INF;

    // Transitions from prev (frame t-1) into bR at frame t
    const fromLastToBlankR = prev[M - 1];
    if (fromLastToBlankR !== NEG_INF) {
      total = logAddExp(total, fromLastToBlankR + H[hRow] + beta[t * U + suffixBlankState]);
    }
    // Transitions from prev[M-1] skipping bR into suffixUnitState at frame t
    if (wEnd < L && W[K - 1] !== P[wEnd] && prev[M - 1] !== NEG_INF) {
      total = logAddExp(total, prev[M - 1] + H[hRow + P[wEnd]] + beta[t * U + suffixUnitState]);
    }

    cur.fill(NEG_INF);
    // State 0 (bL): stay in bL or enter from prefixUnitState
    cur[0] = logAddExp(prev[0], aPrefixUnit) + H[hRow];

    // State 1 (W[0]): stay, from bL, or skip bL from prefixUnitState if W[0] !== P[wStart - 1]
    let acc1 = logAddExp(prev[1], prev[0]);
    if (wStart > 0 && W[0] !== P[wStart - 1]) {
      acc1 = logAddExp(acc1, aPrefixUnit);
    }
    cur[1] = acc1 + H[hRow + W[0]];

    // States 2 .. M-1
    for (let u = 2; u < M; u++) {
      let acc = logAddExp(prev[u], prev[u - 1]);
      if ((u & 1) === 1) {
        const k = (u - 1) >> 1;
        if (W[k] !== W[k - 1]) {
          acc = logAddExp(acc, prev[u - 2]);
        }
        cur[u] = acc + H[hRow + W[k]];
      } else {
        cur[u] = acc + H[hRow];
      }
    }

    const tmp = prev;
    prev = cur;
    cur = tmp;
  }

  if (wEnd === L) {
    total = logAddExp(total, prev[M - 1]);
  }
  return total;
}

function classifySingleEdit(origUnit: number, newUnit: number | null): SiteClass {
  if (newUnit === null) {
    return isVowel(origUnit) ? 'vowel_del' : 'cons_del';
  }
  if (isVowel(origUnit) && isVowel(newUnit)) {
    if (newUnit === origUnit + 3) return 'short_to_long';
    if (origUnit === newUnit + 3) return 'long_to_short';
    return 'vowel_sub';
  }
  return 'cons_sub';
}

interface GeneratedAlt {
  altWindow: number[];
  cls: SiteClass;
  label: string;
}

function generateWindowAlternatives(
  windowUnits: readonly number[],
  tokenNames: readonly string[],
  allowEmpty: boolean,
): GeneratedAlt[] {
  const alts: GeneratedAlt[] = [];
  const W = windowUnits.length;

  for (let pos = 0; pos < W; pos++) {
    const orig = windowUnits[pos];
    // 1. Substitutions in same group in ascending order
    if (isConsonantOrIkhfa(orig)) {
      for (let cand = 2; cand <= 30; cand++) {
        if (cand === orig) continue;
        const altWindow = windowUnits.slice();
        altWindow[pos] = cand;
        alts.push({
          altWindow,
          cls: classifySingleEdit(orig, cand),
          label: `sub${pos}:${tokenNames[cand] ?? cand}`,
        });
      }
    } else if (isVowel(orig)) {
      for (let cand = 31; cand <= 36; cand++) {
        if (cand === orig) continue;
        const altWindow = windowUnits.slice();
        altWindow[pos] = cand;
        alts.push({
          altWindow,
          cls: classifySingleEdit(orig, cand),
          label: `sub${pos}:${tokenNames[cand] ?? cand}`,
        });
      }
    }

    // 2. Deletion of unit at pos
    if (allowEmpty || W > 1) {
      const altWindow = windowUnits.slice(0, pos).concat(windowUnits.slice(pos + 1));
      alts.push({
        altWindow,
        cls: classifySingleEdit(orig, null),
        label: `del${pos}`,
      });
    }

    // 3. Insertion of vowel (31..36) right after consonant/ikhfa with no vowel after it inside window
    const nextInWin = pos + 1 < W ? windowUnits[pos + 1] : null;
    if (isConsonantOrIkhfa(orig) && (nextInWin === null || !isVowel(nextInWin))) {
      for (let v = 31; v <= 36; v++) {
        const altWindow = windowUnits.slice(0, pos + 1).concat([v], windowUnits.slice(pos + 1));
        alts.push({
          altWindow,
          cls: 'vowel_ins',
          label: `ins${pos}:${tokenNames[v] ?? v}`,
        });
      }
    }
  }

  return alts;
}

function fuseEvidence(
  llrA: number,
  llrB: number,
  cls: string,
  fusion: Record<string, any>,
): number {
  const weights = fusion?.a || {};
  const a = typeof weights[cls] === 'number' ? weights[cls] : (typeof weights.default === 'number' ? weights.default : 0.8);
  const clip = Array.isArray(fusion?.clip) && fusion.clip.length === 2 ? fusion.clip : [-30, 30];
  let fused = a * llrA + (1 - a) * llrB;
  if (!Number.isFinite(fused)) fused = -30;
  return Math.max(clip[0], Math.min(clip[1], fused));
}

function viterbiTimingSpans(
  timingHead: EngineHeadData,
  unitsWithBars: readonly number[],
  pathLen: number,
): Array<[number, number, number]> {
  const { frames: T, classes: C, values } = timingHead;
  // Build states: blank(0), word1 units, blank(0), word2 units, ..., blank(0)
  const states: number[] = [0];
  const statePathIdx: number[] = [-1];
  let pCursor = 0;
  for (let idx = 0; idx < unitsWithBars.length; idx++) {
    const u = unitsWithBars[idx];
    if (u === 1) {
      if (states[states.length - 1] !== 0) {
        states.push(0);
        statePathIdx.push(-1);
      }
    } else {
      states.push(u);
      statePathIdx.push(pCursor++);
    }
  }
  if (states[states.length - 1] !== 0) {
    states.push(0);
    statePathIdx.push(-1);
  }

  const S = states.length;
  const backptr = new Int32Array(T * S).fill(-1);
  let prev = new Float64Array(S).fill(NEG_INF);
  let cur = new Float64Array(S).fill(NEG_INF);

  prev[0] = values[0];
  if (S > 1) prev[1] = values[states[1]];

  for (let t = 1; t < T; t++) {
    const row = t * C;
    const bpRow = t * S;
    cur.fill(NEG_INF);
    for (let s = 0; s < S; s++) {
      // Tie-break order: stay (s) before move (s - 1) before jump over blank (s - 2).
      // Since we compare strictly with `>`, staying checked first wins ties.
      let bestScore = prev[s];
      let bestPrev = bestScore > NEG_INF ? s : -1;

      if (s >= 1 && prev[s - 1] > bestScore) {
        bestScore = prev[s - 1];
        bestPrev = s - 1;
      }
      if (s >= 2 && states[s - 1] === 0 && states[s] !== 0 && prev[s - 2] > bestScore) {
        bestScore = prev[s - 2];
        bestPrev = s - 2;
      }

      if (bestPrev >= 0) {
        cur[s] = bestScore + values[row + states[s]];
        backptr[bpRow + s] = bestPrev;
      }
    }
    const tmp = prev;
    prev = cur;
    cur = tmp;
  }

  // End in last blank (S-1) or last unit (S-2); on a tie, last blank wins.
  let endState = S - 1;
  if (S >= 2 && prev[S - 2] > prev[S - 1]) {
    endState = S - 2;
  }

  const pathStates = new Int32Array(T);
  let curState = endState;
  for (let t = T - 1; t >= 0; t--) {
    pathStates[t] = curState;
    if (t > 0) {
      curState = backptr[t * S + curState];
      if (curState < 0) curState = 0;
    }
  }

  const firstFrame = new Int32Array(pathLen).fill(-1);
  const lastFrame = new Int32Array(pathLen).fill(-1);
  for (let t = 0; t < T; t++) {
    const pIdx = statePathIdx[pathStates[t]];
    if (pIdx >= 0) {
      if (firstFrame[pIdx] === -1) firstFrame[pIdx] = t;
      lastFrame[pIdx] = t;
    }
  }

  const spans: Array<[number, number, number]> = [];
  for (let i = 0; i < pathLen; i++) {
    spans.push([i, firstFrame[i], firstFrame[i] >= 0 ? lastFrame[i] + 1 : -1]);
  }
  return spans;
}

function isCheckAllowed(status: string | undefined, name: string, optInSet: Set<string>): boolean {
  if (!status || status === 'off') return false;
  if (status === 'validated') return true;
  if (status === 'experimental' || status === 'unverified') return optInSet.has(name);
  return false;
}

export function evaluateRecitationTake(options: EvaluateTakeOptions): EngineResult {
  const cal = typeof options.calibration === 'string' ? JSON.parse(options.calibration) : options.calibration;
  const ctx = cal?.contexts?.[options.context];
  if (!ctx) {
    throw new Error(`Calibration has no context "${options.context}".`);
  }

  const tokenNames = options.tokenNames || DEFAULT_TOKEN_NAMES;
  const optInSet = new Set(options.optIn || []);
  const calClasses: string[] = Array.isArray(cal.classes) ? cal.classes : Object.keys(ctx.sites || {});

  const { units, words } = options.input;
  const path: number[] = [];
  const pathWord: number[] = [];
  for (let idx = 0; idx < units.length; idx++) {
    if (units[idx] !== 1) {
      path.push(units[idx]);
      pathWord.push(words[idx]);
    }
  }

  const headA = options.heads.log_probs;
  const headB = options.heads.inter1_log_probs;
  const H_A = prepareHeadA(headA);
  const H_B = prepareHeadB(headB);
  const cacheA = buildForwardBackwardCache(H_A, headA.frames, headA.classes, path);
  const cacheB = buildForwardBackwardCache(H_B, headB.frames, headB.classes, path);

  const fusion = ctx.fusion || {};

  // Sites: start at each unit of path that is one of the 28 consonants (2..29)
  const sites: SiteResult[] = [];
  const must_flag: Record<EnginePreset, Array<[number, string]>> = {
    strict: [],
    balanced: [],
    sensitive: [],
    very_sensitive: [],
  };

  for (let i = 0; i < path.length; i++) {
    if (!isConsonant(path[i])) continue;
    const hasVowelAfter = i + 1 < path.length && isVowel(path[i + 1]);
    const wEnd = hasVowelAfter ? i + 2 : i + 1;
    const windowUnits = path.slice(i, wEnd);
    const wordIdx = pathWord[i];

    const alts = generateWindowAlternatives(windowUnits, tokenNames, true);
    const bestByClass: Record<string, SiteAlternativeResult> = {};

    for (const alt of alts) {
      const llA = windowAlternativeLL(cacheA, i, wEnd, alt.altWindow);
      const llB = windowAlternativeLL(cacheB, i, wEnd, alt.altWindow);
      const llrA = llA - cacheA.ll;
      const llrB = llB - cacheB.ll;
      const fused = fuseEvidence(llrA, llrB, alt.cls, fusion);

      const prevBest = bestByClass[alt.cls];
      if (!prevBest || fused > prevBest.fused) {
        bestByClass[alt.cls] = {
          alternative: alt.altWindow,
          label: alt.label,
          llr_log_probs: llrA,
          llr_inter1: llrB,
          fused,
        };
      }
    }

    const flagged = {} as Record<EnginePreset, { classes: string[]; site_class: string | null }>;
    for (const preset of ENGINE_PRESETS) {
      const flaggedClasses: string[] = [];
      let bestSiteClass: string | null = null;
      let bestSiteFused = NEG_INF;

      for (const cls of calClasses) {
        const entry = bestByClass[cls];
        if (!entry) continue;
        const siteCfg = ctx.sites?.[cls];
        if (!isCheckAllowed(siteCfg?.status, cls, optInSet)) continue;
        const thresh = siteCfg?.thresholds?.[preset];
        if (typeof thresh !== 'number') continue;
        if (entry.fused > thresh) {
          flaggedClasses.push(cls);
          if (entry.fused > bestSiteFused) {
            bestSiteFused = entry.fused;
            bestSiteClass = cls;
          }
        }
      }
      flagged[preset] = { classes: flaggedClasses, site_class: bestSiteClass };
      if (bestSiteClass !== null) {
        must_flag[preset].push([i, bestSiteClass]);
      }
    }

    sites.push({
      i,
      window: windowUnits,
      word: wordIdx,
      classes: bestByClass,
      flagged,
    });
  }

  // Step 14: Per-word readout
  const wordsOut: WordResult[] = [];
  if (ctx.word) {
    const wordAllowed = isCheckAllowed(ctx.word.status, 'word', optInSet);
    const wordFloor = typeof ctx.word.floor === 'number' ? ctx.word.floor : 2;

    // Group unit indices in path by word index
    const wordBounds = new Map<number, { start: number; end: number }>();
    for (let i = 0; i < path.length; i++) {
      const w = pathWord[i];
      const existing = wordBounds.get(w);
      if (!existing) wordBounds.set(w, { start: i, end: i + 1 });
      else existing.end = i + 1;
    }

    for (const [wordIdx, bounds] of [...wordBounds.entries()].sort((a, b) => a[0] - b[0])) {
      const winUnits = path.slice(bounds.start, bounds.end);
      const alts = generateWindowAlternatives(winUnits, tokenNames, false);

      let bestFused = NEG_INF;
      let bestLabel = '';
      let bestClass = '';
      for (const alt of alts) {
        const llA = windowAlternativeLL(cacheA, bounds.start, bounds.end, alt.altWindow);
        const llB = windowAlternativeLL(cacheB, bounds.start, bounds.end, alt.altWindow);
        const fused = fuseEvidence(llA - cacheA.ll, llB - cacheB.ll, alt.cls, fusion);
        if (fused > bestFused) {
          bestFused = fused;
          bestLabel = alt.label;
          bestClass = alt.cls;
        }
      }

      const flagged = {} as Record<WordPreset, boolean>;
      for (const wp of WORD_PRESETS) {
        const tau = ctx.word.presets?.[wp]?.tau;
        const cut = typeof tau === 'number' ? Math.max(tau, wordFloor) : wordFloor;
        flagged[wp] = wordAllowed && bestFused >= cut;
      }
      wordsOut.push({
        word: wordIdx,
        fused: bestFused,
        label: bestLabel,
        class: bestClass,
        flagged,
      });
    }
  }

  // Step 10: Spans on timing_log_probs
  const spans = viterbiTimingSpans(options.heads.timing_log_probs, units, path.length);

  // Step 11: Lengthening (madd)
  const shortDurations: number[] = [];
  for (let i = 0; i < path.length; i++) {
    if (isShortVowel(path[i]) && spans[i][1] >= 0) {
      shortDurations.push(spans[i][2] - spans[i][1]);
    }
  }
  shortDurations.sort((a, b) => a - b);
  let shortMedian: number | null = null;
  const minShort = typeof ctx.madd?.min_short_vowels === 'number' ? ctx.madd.min_short_vowels : 3;
  if (shortDurations.length >= minShort && shortDurations.length > 0) {
    const mid = shortDurations.length >> 1;
    shortMedian = (shortDurations.length & 1) === 1
      ? shortDurations[mid]
      : (shortDurations[mid - 1] + shortDurations[mid]) / 2;
  }

  const lastWord = pathWord.length ? pathWord[pathWord.length - 1] : -1;
  let lastWordStart = path.length;
  for (let i = 0; i < path.length; i++) {
    if (pathWord[i] === lastWord) {
      lastWordStart = i;
      break;
    }
  }

  const lengtheningByUnit = new Map<number, LengtheningEntry>();
  for (const entry of options.input.lengthening || []) {
    lengtheningByUnit.set(entry.unit, entry);
  }

  // Include both dataset lengthening entries and stop-madd in last word (long vowel followed by 1 consonant)
  const maddUnitSet = new Set<number>(lengtheningByUnit.keys());
  for (let i = lastWordStart; i < path.length; i++) {
    const u = path[i];
    if (u >= 34 && u <= 36 && i === path.length - 2 && isConsonant(path[i + 1])) {
      maddUnitSet.add(i);
    }
  }

  const maddAllowed = isCheckAllowed(ctx.madd?.status, 'madd', optInSet);
  const lazimStatus = ctx.madd?.cuts?.lazim?.status;
  const lazimAllowed = maddAllowed && isCheckAllowed(lazimStatus, 'lazim', optInSet);

  const maddItems: MaddItemResult[] = [];
  for (const unitIdx of [...maddUnitSet].sort((a, b) => a - b)) {
    const baseEntry = lengtheningByUnit.get(unitIdx);
    const isAaredAtStop =
      unitIdx >= lastWordStart &&
      path[unitIdx] >= 34 &&
      path[unitIdx] <= 36 &&
      unitIdx === path.length - 2 &&
      isConsonant(path[unitIdx + 1]) &&
      (!baseEntry || baseEntry.class === 'fixed2');

    const mClass = isAaredAtStop ? 'free' : (baseEntry?.class || 'fixed2');
    const scoring = isAaredAtStop ? [2, 4, 6] : (baseEntry?.scoring || [2]);
    const spanLen = spans[unitIdx][1] >= 0 ? spans[unitIdx][2] - spans[unitIdx][1] : 0;
    const ratio = shortMedian !== null && shortMedian > 0 ? spanLen / shortMedian : null;

    const count: Record<'strict' | 'balanced', number | null> = { strict: null, balanced: null };
    const flagged: Record<'strict' | 'balanced', boolean> = { strict: false, balanced: false };

    const classAllowed = mClass === 'lazim' ? lazimAllowed : maddAllowed;
    if (ratio !== null) {
      for (const p of MADD_PRESETS) {
        const cutsSource = ctx.madd?.preset_cuts?.[p] || ctx.madd?.cuts || {};
        const clsCuts = cutsSource[mClass] || cutsSource.free;
        const cut24 = clsCuts['2|4'];
        const raw46 = clsCuts['4|6'];
        const cut46 = raw46 > cut24 ? raw46 : cut24;
        const c = ratio < cut24 ? 2 : ratio < cut46 ? 4 : 6;
        count[p] = c;
        flagged[p] = classAllowed && !scoring.includes(c);
      }
    }

    maddItems.push({
      i: unitIdx,
      class: mClass,
      scoring,
      aared_at_stop: isAaredAtStop,
      ratio,
      count,
      flagged,
    });
  }

  // Step 12: Qalqalah
  const qalqalahOut: QalqalahItemResult[] = [];
  const qalHead = options.heads.attr_qalqalah;
  const qalAllowed = isCheckAllowed(ctx.qalqalah?.status, 'qalqalah', optInSet);
  for (let i = 0; i < path.length; i++) {
    if (!QALQALAH_IDS.has(path[i])) continue;
    const nextUnit = i + 1 < path.length ? path[i + 1] : null;
    if (nextUnit !== null && isVowel(nextUnit)) continue;

    let pBurst: number | null = null;
    if (qalHead && spans[i][1] >= 0) {
      const e = spans[i][2];
      const fStart = e + 2;
      const fEnd = Math.min(qalHead.frames, e + 14);
      if (fStart < qalHead.frames && fEnd > fStart) {
        let sum = 0;
        let cnt = 0;
        for (let f = fStart; f < fEnd; f++) {
          const base = f * qalHead.classes;
          sum += qalHead.values[base + 1] + qalHead.values[base + 2];
          cnt++;
        }
        pBurst = sum / cnt;
      }
    }

    const flagged: Record<'strict' | 'balanced', boolean> = { strict: false, balanced: false };
    if (pBurst !== null && qalAllowed) {
      for (const p of MADD_PRESETS) {
        const tau = ctx.qalqalah?.preset_tau?.[p] ?? ctx.qalqalah?.tau;
        if (typeof tau === 'number') flagged[p] = pBurst < tau;
      }
    }
    qalqalahOut.push({ i, p_burst: pBurst, flagged });
  }

  // Step 13: Gemination
  const gemOut: GeminationItemResult[] = [];
  const gemHead = options.heads.gem;
  const gemAllowed = isCheckAllowed(ctx.gemination?.status, 'gemination', optInSet);
  for (const unitIdx of options.input.geminate || []) {
    let pHeld: number | null = null;
    if (gemHead && spans[unitIdx] && spans[unitIdx][1] >= 0) {
      const f0 = spans[unitIdx][1];
      const f1 = Math.max(f0 + 1, spans[unitIdx][2]);
      const clampedEnd = Math.min(gemHead.frames, f1);
      if (f0 < clampedEnd) {
        let sum = 0;
        let cnt = 0;
        for (let f = f0; f < clampedEnd; f++) {
          sum += gemHead.values[f * gemHead.classes + 1];
          cnt++;
        }
        pHeld = sum / cnt;
      }
    }

    const flagged: Record<'strict' | 'balanced', boolean> = { strict: false, balanced: false };
    if (pHeld !== null && gemAllowed) {
      for (const p of MADD_PRESETS) {
        const tau = ctx.gemination?.preset_tau?.[p] ?? ctx.gemination?.tau;
        if (typeof tau === 'number') flagged[p] = pHeld < tau;
      }
    }
    gemOut.push({ i: unitIdx, p_held: pHeld, flagged });
  }

  return {
    path,
    path_word: pathWord,
    sites,
    words: wordsOut,
    spans,
    madd: {
      short_vowel_median_frames: shortMedian,
      items: maddItems,
    },
    qalqalah: qalqalahOut,
    gemination: gemOut,
    must_flag,
  };
}
