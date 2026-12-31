# Quran Video Creator

A separate full-stack project based on the supplied Content Factory codebase. It turns a Quran-recitation video link or uploaded video into one MP4 with synchronized Quran Arabic and the supplied English translation.

## What it does

1. Accepts TikTok, Instagram, YouTube, or supported direct video URLs, or a local video upload.
2. Lets you choose **Original background** or **Pure black screen**.
   - **Original:** keeps the source footage, display aspect ratio, and frame dimensions.
   - **Black:** replaces the visuals with a pure-black 1080×1920 (9:16) canvas.
   - Both modes preserve the source video's recitation audio.
3. Extracts 16 kHz mono audio anchored to video frame 0 and analyzes actual recitation using **TajweedFormer V4** (`@quran-lab/tajweedformer` in the browser).
4. Matches the TajweedFormer phonetic output against the canonical 6,236-Ayah Hafs corpus, then runs **Montreal Forced Aligner 3.4.5 + `Quran-Lab/mfa-quran-hafs`** locally inside the same container (`/opt/mfa-env` + `/opt/mfa-models/quran-hafs` over loopback `127.0.0.1:3001`) to generate cross-validated word- and phoneme-level timestamps (`tajweedformer-v4+mfa-quran-hafs`).
5. Retrieves the Arabic verse from `data/quran/ar.json` and the English wording exclusively from `data/quran/en-mustafa-khattab-2018.json` (Mustafa Khattab 2018).
6. Splits each detected Ayah into progressive Arabic phrase captions using recognized Quranic word order, verified MFA/TajweedFormer word boundaries, reciter pauses, waqf marks, grammatical constraints, and readable caption length. Semantic phrase-to-translation alignment uses Google AI Studio's managed `GEMINI_API_KEY` (token indices only — never rewriting or paraphrasing Quran wording).

## Quick start

### Requirements

- Node.js 22 or newer
- Python 3.11 with Montreal Forced Aligner `3.4.5`, `kalpy=0.10.6`, and `kaldi=5.5.1172` in `/opt/mfa-env`
- `Quran-Lab/mfa-quran-hafs` model files in `/opt/mfa-models/quran-hafs`
- FFmpeg and FFprobe (with `librsvg` + `fontconfig` support; `ffmpeg-static` / `ffprobe-static` also bundled)
- `VITE_QURANLAB_KEY` (Quran Lab Web key, origin-restricted at `sdk.quranlab.ai`)
- `GEMINI_API_KEY` (injected automatically inside Google AI Studio)

### Docker (Single-Container Production)

The root `Dockerfile` builds one self-contained image containing Node.js, FFmpeg, `/opt/mfa-env` (MFA 3.4.5 + Kaldi + Kalpy), and pre-verified `/opt/mfa-models/quran-hafs` weights:

```bash
docker build -t quran-video-creator .
docker run --rm -p 3000:3000 \
  -e VITE_QURANLAB_KEY="qlk_v1_..." \
  -e GEMINI_API_KEY="YOUR_GEMINI_KEY" \
  -v quran-projects:/app/data/projects \
  quran-video-creator
```

## Environment variables

| Variable | Purpose | Default |
|---|---|---|
| `VITE_QURANLAB_KEY` | **Only manually required key** — origin-locked Quran Lab Web key (`sdk.quranlab.ai`) | empty |
| `GEMINI_API_KEY` | Automatically injected by Google AI Studio on the server | AI Studio managed |
| `PORT` | HTTP port | `3000` |

Keep `.env.local` private and never commit keys into source files. MFA runs strictly on loopback `127.0.0.1:3001` inside the same container and requires no external URL or token.

## Output files

Each completed project contains:

- `Quran-Video.mp4` — final rendered video
- `recognized-ayahs.json` — Surah/Ayah references and display timings
- `layout-report.json` — layout fit and font-size details for the generated verses
- `arabic-transcript.txt` and `timed-words.json` — AI transcript and timing used for recognition
- `recitation.wav` and `recitation-ai.mp3` — intermediate recognition audio

Temporary Arabic PNG layers and the intermediate overlay video are removed after successful rendering.

## Rendering details

- The supplied DigitalKhatt Quran font is shaped with Pillow's RAQM/HarfBuzz engine before video composition. This avoids broken Arabic letter connections that can occur when the font is sent directly through FFmpeg/libass.
- The supplied Inter Italic font is used for the translation.
- Each phrase is centered as one visual group, with the English phrase immediately beneath its corresponding Arabic phrase; Arabic and English wrap and scale independently.
- Original mode overlays on the source frames at their original dimensions; black mode uses a pure-black 1080×1920 portrait canvas.
- The original source audio is retained and encoded as AAC in the final MP4.
- No waveform, individual-word karaoke highlighting, AI-generated Quran wording, or automatic social-media publishing is included.

## Automated checks

```bash
npm run typecheck
npm run qa:quran
npm test
npm run build
```

Processing keeps the pre-render canonical text-integrity check so a mismatched or incomplete Arabic/English pair is never rendered from stale project data. It does not run post-render layout/audio-duration/FFprobe quality-gate passes that can delay or block an otherwise completed render. FFmpeg errors still fail the render itself. A full end-to-end recognition run requires a valid Gemini API key, a supported source video containing Quran recitation, and working FFmpeg/FFprobe. `yt-dlp` is needed for many social-media links; direct uploads do not depend on it. An unfinished project is marked interrupted if the server restarts while it is processing.

## Reference media

`reference/sample-videos/` contains the seven videos supplied for visual review. They are included as reference material only; they are not automatically processed when the app starts.
