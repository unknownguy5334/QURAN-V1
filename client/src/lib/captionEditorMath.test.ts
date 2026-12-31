import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectCaptionIssues,
  findActiveCaptionIndex,
  fixOverlappingCaptions,
  formatEditorTime,
  mergeWithNextSegment,
  nudgeCaptionTime,
  segmentsEqual,
  splitCaptionSegment,
} from './captionEditorMath';
import type { AyahSegment } from '../types';

const sample: AyahSegment[] = [
  { id: '1', surah: 36, ayah: 59, start: 0.4, end: 5.0, arabic: 'وَٱمۡتَٰزُواْ ٱلۡيَوۡمَ أَيُّهَا ٱلۡمُجۡرِمُونَ', english: 'Step away this Day, O wicked ones!', confidence: 1, source: 'transcript-alignment', isAyahEnd: true },
  { id: '2', surah: 36, ayah: 60, start: 4.5, end: 9.0, arabic: 'أَلَمۡ أَعۡهَدۡ إِلَيۡكُمۡ يَٰبَنِيٓ ءَادَمَ', english: 'Did I not command you, O Children of Adam,', confidence: 1, source: 'transcript-alignment', isAyahEnd: false },
];

describe('captionEditorMath', () => {
  it('formats timestamps cleanly', () => {
    assert.equal(formatEditorTime(0), '0:00.00');
    assert.equal(formatEditorTime(65.432), '1:05.43');
    assert.equal(formatEditorTime(83.999), '1:24.00');
  });

  it('finds active caption at playhead time', () => {
    assert.equal(findActiveCaptionIndex(sample, 0.2), -1);
    assert.equal(findActiveCaptionIndex(sample, 2.5), 0);
    assert.equal(findActiveCaptionIndex(sample, 7.0), 1);
  });

  it('detects and repairs overlapping caption timestamps', () => {
    const issues = detectCaptionIssues(sample, 10);
    assert.equal(issues.length, 1);
    assert.equal(issues[0].type, 'overlap');

    const fixed = fixOverlappingCaptions(sample, 10);
    assert.equal(detectCaptionIssues(fixed, 10).length, 0);
    assert.ok(fixed[0].end <= fixed[1].start);
  });

  it('nudges times within bounds without inverting start/end', () => {
    const nudgedStart = nudgeCaptionTime(sample[0], 'start', -1.0, 10);
    assert.equal(nudgedStart.start, 0);
    const nudgedEnd = nudgeCaptionTime(sample[0], 'end', 20, 10);
    assert.equal(nudgedEnd.end, 10);
  });

  it('splits and merges captions cleanly', () => {
    const split = splitCaptionSegment(sample, 0, 2.5);
    assert.equal(split.length, 3);
    assert.equal(split[0].end, 2.5);
    assert.equal(split[1].start, 2.5);
    assert.equal(split[0].isAyahEnd, false);

    const merged = mergeWithNextSegment(split, 0);
    assert.equal(merged.length, 2);
    assert.equal(merged[0].start, 0.4);
    assert.equal(merged[0].end, 5.0);
  });

  it('detects dirty changes accurately', () => {
    assert.equal(segmentsEqual(sample, sample.map((s) => ({ ...s }))), true);
    const edited = sample.map((s, i) => (i === 0 ? { ...s, english: 'Edited text' } : { ...s }));
    assert.equal(segmentsEqual(sample, edited), false);
  });
});
