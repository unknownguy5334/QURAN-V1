import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { evaluateRecitationTake, fullCtcForward, type EngineHeadData, type EngineHeadsMap } from './tajweedEngine';

interface VectorHeadRaw {
  frames: number;
  classes: number;
  float32le_base64: string;
}

interface VectorCase {
  context: string;
  clip: string;
  kind: string;
  ayah: [number, number];
  input: {
    units: number[];
    words: number[];
    lengthening?: Array<{ unit: number; class: string; scoring: number[] }>;
    geminate?: number[];
  };
  calibration_changes?: Record<string, unknown>;
  opt_in?: string[];
  heads?: Record<string, VectorHeadRaw>;
  heads_from?: string | null;
  path: number[];
  path_word: number[];
  sites: any[];
  words: any[];
  spans: Array<[number, number, number]>;
  madd: any;
  qalqalah: any[];
  gemination: any[];
  must_flag: Record<string, Array<[number, string]>>;
}

function decodeFloat32Base64(b64: string): Float32Array {
  const buf = Buffer.from(b64, 'base64');
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return new Float32Array(ab);
}

function decodeHeads(rawHeads: Record<string, VectorHeadRaw>): EngineHeadsMap {
  const get = (name: string): EngineHeadData => {
    const h = rawHeads[name];
    assert.ok(h, `Missing head ${name}`);
    return { frames: h.frames, classes: h.classes, values: decodeFloat32Base64(h.float32le_base64) };
  };
  const opt = (name: string): EngineHeadData | null => {
    const h = rawHeads[name];
    return h ? { frames: h.frames, classes: h.classes, values: decodeFloat32Base64(h.float32le_base64) } : null;
  };
  return {
    log_probs: get('log_probs'),
    inter1_log_probs: get('inter1_log_probs'),
    timing_log_probs: get('timing_log_probs'),
    attr_qalqalah: opt('attr_qalqalah'),
    gem: opt('gem'),
  };
}

function applyCalibrationChanges(baseCal: Record<string, any>, changes?: Record<string, unknown>): Record<string, any> {
  const copy = JSON.parse(JSON.stringify(baseCal));
  if (!changes) return copy;
  for (const [dotPath, value] of Object.entries(changes)) {
    const parts = dotPath.split('.');
    let cursor: any = copy;
    for (let i = 0; i < parts.length - 1; i++) {
      cursor = cursor[parts[i]];
    }
    cursor[parts[parts.length - 1]] = value;
  }
  return copy;
}

const VECTORS_PATH = path.resolve(process.cwd(), 'data/quranlab/engine-vectors-v4.0.json');

test('TajweedFormer feedback engine matches all published v4.0.0 engine vectors within tolerances', () => {
  const raw = JSON.parse(fs.readFileSync(VECTORS_PATH, 'utf8'));
  const baseCal = JSON.parse(raw.calibration);
  const tol = raw.tolerance as { llr: number; probability: number; ratio: number; spans: number };

  const headsByCaseKey = new Map<string, EngineHeadsMap>();
  for (const c of raw.cases as VectorCase[]) {
    if (c.heads) {
      headsByCaseKey.set(`${c.context}/${c.clip}`, decodeHeads(c.heads));
    }
  }

  let testedCases = 0;
  for (const c of raw.cases as VectorCase[]) {
    const heads = c.heads
      ? decodeHeads(c.heads)
      : c.heads_from
        ? headsByCaseKey.get(c.heads_from)
        : undefined;
    if (!heads) continue;
    testedCases++;

    const cal = applyCalibrationChanges(baseCal, c.calibration_changes);
    const actual = evaluateRecitationTake({
      heads,
      calibration: cal,
      context: c.context,
      input: c.input,
      optIn: c.opt_in || [],
    });

    const tag = `${c.context}/${c.clip} (${c.kind})`;
    assert.deepEqual(actual.path, c.path, `${tag}: path`);
    assert.deepEqual(actual.path_word, c.path_word, `${tag}: path_word`);
    assert.deepEqual(actual.spans, c.spans, `${tag}: spans`);

    // Sites
    assert.equal(actual.sites.length, c.sites.length, `${tag}: sites count`);
    for (let sIdx = 0; sIdx < c.sites.length; sIdx++) {
      const expSite = c.sites[sIdx];
      const actSite = actual.sites[sIdx];
      assert.equal(actSite.i, expSite.i, `${tag} site ${sIdx} i`);
      assert.deepEqual(actSite.window, expSite.window, `${tag} site ${sIdx} window`);
      assert.equal(actSite.word, expSite.word, `${tag} site ${sIdx} word`);
      assert.deepEqual(actSite.flagged, expSite.flagged, `${tag} site ${sIdx} flagged`);

      for (const [cls, expAlt] of Object.entries<any>(expSite.classes)) {
        const actAlt = actSite.classes[cls];
        assert.ok(actAlt, `${tag} site ${sIdx} missing class ${cls}`);
        assert.deepEqual(actAlt.alternative, expAlt.alternative, `${tag} site ${sIdx} ${cls} alt`);
        assert.equal(actAlt.label, expAlt.label, `${tag} site ${sIdx} ${cls} label`);
        assert.ok(
          Math.abs(Math.max(-30, Math.min(30, actAlt.llr_log_probs)) - expAlt.llr_log_probs) <= tol.llr,
          `${tag} site ${sIdx} ${cls} llr_log_probs: ${actAlt.llr_log_probs} vs ${expAlt.llr_log_probs}`,
        );
        assert.ok(
          Math.abs(Math.max(-30, Math.min(30, actAlt.llr_inter1)) - expAlt.llr_inter1) <= tol.llr,
          `${tag} site ${sIdx} ${cls} llr_inter1: ${actAlt.llr_inter1} vs ${expAlt.llr_inter1}`,
        );
        assert.ok(
          Math.abs(actAlt.fused - expAlt.fused) <= tol.llr,
          `${tag} site ${sIdx} ${cls} fused: ${actAlt.fused} vs ${expAlt.fused}`,
        );
      }
    }

    // Words
    assert.equal(actual.words.length, c.words.length, `${tag}: words count`);
    for (let wIdx = 0; wIdx < c.words.length; wIdx++) {
      const expW = c.words[wIdx];
      const actW = actual.words[wIdx];
      assert.equal(actW.word, expW.word, `${tag} word ${wIdx}`);
      assert.equal(actW.label, expW.label, `${tag} word ${wIdx} label`);
      assert.equal(actW.class, expW.class, `${tag} word ${wIdx} class`);
      assert.deepEqual(actW.flagged, expW.flagged, `${tag} word ${wIdx} flagged`);
      assert.ok(Math.abs(actW.fused - expW.fused) <= tol.llr, `${tag} word ${wIdx} fused`);
    }

    // Madd
    assert.equal(actual.madd.short_vowel_median_frames, c.madd.short_vowel_median_frames, `${tag}: madd median`);
    assert.equal(actual.madd.items.length, c.madd.items.length, `${tag}: madd items count`);
    for (let mIdx = 0; mIdx < c.madd.items.length; mIdx++) {
      const expM = c.madd.items[mIdx];
      const actM = actual.madd.items[mIdx];
      assert.equal(actM.i, expM.i, `${tag} madd ${mIdx} i`);
      assert.equal(actM.class, expM.class, `${tag} madd ${mIdx} class`);
      assert.equal(actM.aared_at_stop, expM.aared_at_stop, `${tag} madd ${mIdx} aared_at_stop`);
      assert.deepEqual(actM.count, expM.count, `${tag} madd ${mIdx} count`);
      assert.deepEqual(actM.flagged, expM.flagged, `${tag} madd ${mIdx} flagged`);
      if (expM.ratio === null) {
        assert.equal(actM.ratio, null, `${tag} madd ${mIdx} ratio`);
      } else {
        assert.ok(actM.ratio !== null && Math.abs(actM.ratio - expM.ratio) <= tol.ratio, `${tag} madd ${mIdx} ratio`);
      }
    }

    // Qalqalah
    assert.equal(actual.qalqalah.length, c.qalqalah.length, `${tag}: qalqalah count`);
    for (let qIdx = 0; qIdx < c.qalqalah.length; qIdx++) {
      const expQ = c.qalqalah[qIdx];
      const actQ = actual.qalqalah[qIdx];
      assert.equal(actQ.i, expQ.i, `${tag} qal ${qIdx} i`);
      assert.deepEqual(actQ.flagged, expQ.flagged, `${tag} qal ${qIdx} flagged`);
      if (expQ.p_burst === null) {
        assert.equal(actQ.p_burst, null, `${tag} qal ${qIdx} p_burst`);
      } else {
        assert.ok(actQ.p_burst !== null && Math.abs(actQ.p_burst - expQ.p_burst) <= tol.probability, `${tag} qal ${qIdx} p_burst`);
      }
    }

    // Gemination
    assert.equal(actual.gemination.length, c.gemination.length, `${tag}: gemination count`);
    for (let gIdx = 0; gIdx < c.gemination.length; gIdx++) {
      const expG = c.gemination[gIdx];
      const actG = actual.gemination[gIdx];
      assert.equal(actG.i, expG.i, `${tag} gem ${gIdx} i`);
      assert.deepEqual(actG.flagged, expG.flagged, `${tag} gem ${gIdx} flagged`);
      if (expG.p_held === null) {
        assert.equal(actG.p_held, null, `${tag} gem ${gIdx} p_held`);
      } else {
        assert.ok(actG.p_held !== null && Math.abs(actG.p_held - expG.p_held) <= tol.probability, `${tag} gem ${gIdx} p_held`);
      }
    }

    assert.deepEqual(actual.must_flag, c.must_flag, `${tag}: must_flag`);
  }

  assert.ok(testedCases >= 15, `Expected at least 15 vector cases with heads, tested ${testedCases}`);

  // Also verify windowAlternativeLL matches naive fullCtcForward on first case
  const firstCase = (raw.cases as VectorCase[]).find((c) => Boolean(c.heads))!;
  const h0 = decodeHeads(firstCase.heads!);
  const H = new Float64Array(h0.log_probs.values.length);
  for (let i = 0; i < H.length; i++) H[i] = h0.log_probs.values[i];
  const llBase = fullCtcForward(H, h0.log_probs.frames, h0.log_probs.classes, firstCase.path);
  const res0 = evaluateRecitationTake({ heads: h0, calibration: baseCal, context: firstCase.context, input: firstCase.input });
  const s0 = res0.sites[0];
  const delAltPath = firstCase.path.slice(0, s0.i).concat(s0.classes.cons_del.alternative, firstCase.path.slice(s0.i + s0.window.length));
  const llDelNaive = fullCtcForward(H, h0.log_probs.frames, h0.log_probs.classes, delAltPath);
  assert.ok(Math.abs((llDelNaive - llBase) - s0.classes.cons_del.llr_log_probs) < 1e-9, 'prefix/suffix CTC matches full forward');
});
