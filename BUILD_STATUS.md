# Build and validation status

## Caption behavior

The application creates progressive, recitation-following Arabic phrase captions. Arabic phrase boundaries are chosen using the recognized Quranic word sequence, available word timestamps and reciter pauses, waqf marks, grammatical constraints, and readable caption length.

A semantic alignment pass assigns each Arabic phrase an exact contiguous token range from that same Ayah's canonical Mustafa Khattab translation. Gemini receives the phrase boundaries and returns only English token ranges; it cannot rewrite or paraphrase the translation. The application validates exact ordered token coverage, confidence (minimum 0.85), translator-bracket integrity, Arabic construct/binder boundaries, lexical anchors, and selected multiword meaning units.

The alignment validator now explicitly protects the failure patterns identified in Al-An'am 6:4-6:7, 6:10 and 6:14, including “comes to them”, “came to them”, “more established ... than you”, “would have said”, “were overtaken”, “guardian”, “Originator”, and “provides for all”. These are regression cases, not an exhaustive dictionary of every possible Quranic construction. If a phrase mapping fails a check, the application first merges only the adjacent Arabic/English phrase ranges implicated by the validator and rechecks the result. Unaffected phrase captions remain progressive. If the mismatch cannot be localized or the repaired mapping still fails, a complete Ayah falls back to one caption containing the full canonical Arabic and English; unsafe partial-Ayah mappings stop before rendering. If only part of an Ayah was recited and a safe contiguous translation span cannot be established, processing stops before rendering rather than inventing a translation.

Old saved phrase maps are invalidated by `QURAN_PHRASE_ALIGNMENT_VERSION = 11` and rebuilt under the updated validator.

## Checks completed for this update

- Al-An'am negative regression cases: the previously mispaired examples for 6:4, 6:5, 6:6, 6:7, 6:10 and 6:14 are rejected by the semantic validator.
- Al-An'am positive regression cases: corresponding corrected phrase pairings for 6:4, 6:5, 6:6, 6:7, 6:10 and 6:14 are accepted; the safe two-phrase 6:9 case remains accepted.
- Al-Imran 3:1-5 regression harness: passed. 3:2 keeps “There is no god” with the Arabic phrase containing إِلَٰهَ; 3:4 keeps “Allah’s revelations” with بِـَٔايَٰتِ ٱللَّهِ and keeps “severe torment” with لَهُمۡ عَذَابٞ شَدِيدٞ. 3:5 remains one caption when safe contiguous English phrase boundaries cannot be established.
- Negative 3:2 and 3:4 regression cases: the previous incorrect mappings are rejected and automatically collapse to the full Ayah plus its full canonical translation.
- Quran-wide deterministic phrase sweep: **6,236 Ayahs**, **18,845 phrase captions**, **4,480 Ayahs split**, **0 Arabic reconstruction or canonical English reconstruction errors**. This verifies source coverage/order and fail-safe local fallback behavior; it does not prove every live model alignment is semantically perfect.
- Exact-source token slicing: checked. The aligner supplies token offsets only; accepted English phrase text is sliced from the canonical translation.
- TypeScript syntax transpilation: checked for the changed TypeScript files; no syntax diagnostics.
- Project JSON and final ZIP integrity: checked after packaging.

## Checks not completed

- Full `npm test`, project type-check, and production build were not run because this ZIP has no installed `node_modules` and a full dependency install was unavailable. The targeted validation harnesses above are not a substitute for the complete project test/build commands.
- No live Gemini request was run. The positive and negative semantic cases were exercised with deterministic fixtures, but a provider can still make a semantic mistake outside the known rules. The validator is designed to reject known and structurally detectable misalignments and to merge an uncertain complete Ayah rather than display an unsupported phrase pairing; it cannot mathematically prove every generated boundary correct.
- No complete MP4 was produced from a new recitation in this environment. Real word-level timing, difficult recitation, speech-recognition omissions, and final on-screen transitions still need testing against actual audio.

## Processing and export behavior

The semantic alignment pass runs before rendering because it determines which canonical translation words belong under each Arabic phrase. It is a necessary text-pairing step, not a post-render/export-quality gate. The slow post-render validation pass and per-chunk FFprobe gates remain removed. FFmpeg must still report a successful export, and lightweight pre-render text/alignment checks remain to prevent known-invalid Quran captions from being rendered.
