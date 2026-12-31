import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadQuranIndex } from './quran.js';
import { validateStoredProjectSegments } from './quran-phrases.js';
import {
  buildYasinTemplateSegments,
  YASIN_TEMPLATE_ASSET_FILENAME,
  YASIN_TEMPLATE_DURATION_SEC,
  YASIN_TEMPLATE_PROJECT_ID,
} from './templates.js';

describe('Yasin 36:59-65 template', () => {
  it('uses a valid hex project ID and ships its MP4 asset', () => {
    assert.match(YASIN_TEMPLATE_PROJECT_ID, /^[a-f0-9]{20,40}$/i);
    const assetPath = path.resolve(process.cwd(), 'public', YASIN_TEMPLATE_ASSET_FILENAME);
    assert.ok(fs.existsSync(assetPath), `Missing ${assetPath}`);
  });

  it('has 20 ordered, non-overlapping phrases that pass canonical Quran integrity checks', async () => {
    const quranIndex = await loadQuranIndex();
    const segments = buildYasinTemplateSegments();
    assert.equal(segments.length, 20);
    for (let i = 0; i < segments.length; i++) {
      assert.ok(segments[i].end > segments[i].start, `Segment ${i} must have end > start`);
      assert.ok(segments[i].end <= YASIN_TEMPLATE_DURATION_SEC + 0.05);
      if (i > 0) {
        assert.ok(segments[i].start >= segments[i - 1].end - 0.01, `Segment ${i} overlaps previous`);
      }
    }
    const integrity = validateStoredProjectSegments(segments, quranIndex);
    assert.equal(integrity.ok, true, integrity.reason || 'Template failed Quran integrity check');
  });
});
