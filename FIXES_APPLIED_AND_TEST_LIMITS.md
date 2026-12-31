# Fixes applied and verification limits

This package uses progressive, recitation-following Arabic captions like the manually edited reference videos. Each displayed Arabic phrase is paired with a contiguous part of the same Ayah's canonical Mustafa Khattab English translation.

## Caption and synchronization behavior

1. **Progressive phrase captions.** Ayahs are split into ordered Arabic chunks using recognized word order, reciter pauses, waqf marks, grammatical constraints, and readable phrase length.
2. **Audio-following timing.** Real recognized-word timestamps anchor phrase starts and ends. Detected pauses between consecutive timed words can influence boundaries, including in short Ayahs. Captions remain ordered and non-overlapping.
3. **Arabic construction safeguards.** The splitter avoids breaking Arabic particles, attached prepositions/pronouns, and known construct relationships where a split would leave an incomplete phrase.
4. **Canonical English only.** The semantic aligner returns contiguous English token ranges. It cannot produce replacement translation text. Every accepted phrase string is sliced directly from the supplied canonical translation.
5. **Phrase-level semantic validation.** In addition to exact translation reconstruction, the validator checks whether known Arabic meaning anchors occur in the same caption as their English counterparts. New multiword checks protect expressions such as تَأْتِيهِم ↔ “comes to them”, جَاءَهُم ↔ “came to them”, لَقَالَ ↔ “would have said”, فَحَاقَ ↔ “were overtaken”, and phrase-level constructions such as مَكَّنَّاهُمْ ... لَكُمْ ↔ “more established ... than you”. The Al-An'am 6:4-6:7, 6:10 and 6:14 regressions are included in the test suite; the production-path tests verify the unsafe boundaries are locally merged while unaffected captions are retained.
6. **Fail-safe merging.** If a phrase boundary fails validation, the application first merges only the adjacent phrase range implicated by the semantic check, preserving the remaining safe phrase captions. If the check still fails or the boundary cannot be localized, a complete Ayah falls back to one complete Arabic Ayah + canonical English caption. The app does not keep a known-bad split merely to preserve more captions.
7. **Partial recitation.** For an incomplete Ayah, the app captions only the recognized Arabic portion and its matching contiguous translation span. If it cannot establish a safe translation span, it stops before rendering instead of inventing text.
8. **Cache invalidation.** `QURAN_PHRASE_ALIGNMENT_VERSION` is `11`, so previously stored phrase alignments are rebuilt under the updated semantic checks.

## Visual style retained

- Centered white Uthmanic Arabic using the project's KFGQPC Hafs font.
- Smaller centered white italic English directly underneath.
- No caption background panel; restrained shadow/outline over footage.
- Portrait font sizing matched to the sampled manual edit; landscape keeps a larger Arabic hierarchy.
- Near-fitting Arabic lines may receive a centered horizontal fit capped at 12% compression; longer text wraps rather than receiving aggressive distortion.
- Caption fades remain in place rather than moving upward unnecessarily.

## Processing overhead

The semantic alignment request happens before rendering because the application must determine which fixed English words belong underneath each Arabic phrase. It is not an extra post-render export gate. The slow post-render quality-validation pass and per-chunk FFprobe checks remain removed. FFmpeg's own export result and quick pre-render Quran-text/alignment checks remain.

## Verification

- Al-An'am negative semantic fixtures: **6:4, 6:5, 6:6, 6:7, 6:10, 6:14 rejected** for the previously observed wrong phrase pairings.
- Al-An'am positive fixtures: corrected pairings for those six Ayahs **accepted**; safe phrase alignment for **6:9 accepted**.
- Al-Imran 3:1-5 harness: **passed** with the intended 3:2 and 3:4 phrase pairings; 3:5 safely remains a whole-Ayah caption if no reliable phrase partition is found.
- Quran-wide local deterministic sweep: **6,236 Ayahs**, **18,845 phrase captions**, **4,480 Ayahs split**, **0 Arabic coverage/order or canonical English reconstruction errors**.
- Changed TypeScript files: syntax transpilation completed without diagnostics.
- ZIP archive integrity: verified after packaging.

## Limits that remain

The offline corpus sweep proves exact reconstruction of the original Arabic and exact ordered reconstruction of the supplied English. It does not by itself prove semantic correctness for every possible phrase boundary. The new semantic rules cover the known regressions and a larger set of lexical anchors; no finite hand-written list can encode every Arabic construction. An unknown semantic mismatch may still be returned by a live model unless it triggers a rule or confidence fallback. Full general semantic verification would require either independently validated alignments or a broader trusted word/phrase-level Quran translation alignment resource.

Real audio synchronization depends on the speech recognizer's timestamp quality. A live Gemini run and complete MP4 export from representative recitations were not performed in this environment. The full npm test suite, project type-check, and production build were also not completed because dependencies were not installed and could not be installed here.
