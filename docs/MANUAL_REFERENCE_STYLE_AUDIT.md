# Manual Quran Video Reference Style Audit

The supplied `QURAN VIDEOS.zip` contains seven manually edited clips in both portrait and landscape formats. The dominant treatment (visible in six of the seven clips) is:

- KFGQPC/Uthmanic-style Arabic, centered and generally kept to one line when the phrase can fit cleanly.
- A smaller, centered English translation directly underneath, using an italic sans-serif face.
- White text over either plain black or the original footage; no persistent caption card or pill.
- A restrained dark edge/shadow only when the footage is behind the text.
- A stable text block near the vertical center, with balanced English line breaks and no TikTok right-rail / bottom-caption obstruction.
- Little or no movement in the text itself; the clips mainly change the caption content between phrases.

One clip uses bright per-caption colors with a heavier dark outline. This is a secondary style, not the dominant look, so it is not selected as the default.

## Renderer changes made

1. Kept the project's KFGQPC Hafs Arabic font and Inter Italic English font; those already closely match the dominant references.
2. Matched portrait sizing to the supplied frames: the short Arabic line is approximately 4% of frame width and the italic English line approximately 4.4%, so both have comparable visible height. Landscape Arabic remains substantially larger than English, matching the landscape examples.
3. Reduced the default shadow and outline to a subtle level, kept the backdrop disabled, and retained white text.
4. Changed the default entrance/exit to a short fade without the previous rise/mirror movement.
5. Added centered Arabic horizontal fit for near-fitting lines. It can compress a line by at most 12%; if more compression would be needed, the renderer wraps the text instead of distorting the Arabic glyphs further. Portrait Arabic sizing was reduced after pixel comparison of the same phrase: the reference glyph height was about 15 px at 360x640, while the prior project rendering was about 26 px. This is a straight horizontal fit, not curved/arched text warping; the supplied references do not show curved text.
6. Applied the same Arabic fit transform in the final SVG renderer and the live Studio preview.
7. Bumped the browser settings key so old saved typography defaults do not silently override the new reference-matched defaults.

The renderer continues to preserve the complete canonical Arabic Ayah and its complete canonical English translation as a pair. Some of the manual references show shorter phrase-by-phrase excerpts; that content/timing behavior is deliberately not changed by this typography update, because heuristic translation splitting could pair English text with the wrong Arabic phrase.

## Portrait reference measurement

The phrase `أَضَاعُوا الصَّلَاةَ` was compared in the 360x640 manual edit against a render made with the packaged KFGQPC font. The reference Arabic ink height is approximately 15 px; the previous project setting produced approximately 26 px. The portrait target now uses a 4.0%-of-frame-width Arabic base size (with a minimum suitable for low-resolution inputs) and a 4.4%-of-frame-width italic English base size. In portrait, the Arabic and English are no longer forced into an artificial 1.42 font-size ratio; landscape keeps the larger Arabic hierarchy visible in its references.
