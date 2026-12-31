"""Persistent HTTP worker running Quran-Lab/mfa-quran-hafs via KalpyAligner (MFA 3.4).

Runs as a local supervised worker (default 127.0.0.1:3001) or containerized on Cloud Run.
Receives canonical Quranic Arabic word sequences + time bounds, runs Viterbi forced alignment
against 16 kHz mono WAV audio, and returns authoritative phoneme- and word-level timestamps.
"""

from __future__ import annotations

import base64
from collections import OrderedDict
import faulthandler
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import os
from pathlib import Path
import resource
import shutil
import sys
import tempfile
import threading
import time
import traceback
from typing import Any, Dict, List, Optional, Tuple
import wave
import zipfile

faulthandler.enable(file=sys.stderr, all_threads=True)

import numpy as np

# Ensure local imports work regardless of CWD
THIS_DIR = Path(__file__).resolve().parent
if str(THIS_DIR) not in sys.path:
    sys.path.insert(0, str(THIS_DIR))

# Ensure MFA / Kaldi thirdparty binaries are on PATH
for mfa_bin_candidate in ("/opt/mfa-env/bin", str(THIS_DIR.parent.parent / ".mfa" / "env" / "bin")):
    if os.path.isdir(mfa_bin_candidate) and mfa_bin_candidate not in os.environ.get("PATH", "").split(":"):
        os.environ["PATH"] = f"{mfa_bin_candidate}:{os.environ.get('PATH', '')}"

import kalpy.aligner
from kalpy.exceptions import AlignerError
import kalpy.feat.cmvn
import kalpy.fstext.lexicon
import kalpy.models
import kalpy.utterance

from quran_dict_mapper import QuranDictMapper, strip_waqf


_SYSTEM_MODEL_DIR = Path("/opt/mfa-models/quran-hafs")
_WORKSPACE_MODEL_DIR = THIS_DIR.parent.parent / ".mfa" / "models" / "quran-hafs"
MODEL_DIR = _SYSTEM_MODEL_DIR if (_SYSTEM_MODEL_DIR / "quran_hafs.dict").is_file() else _WORKSPACE_MODEL_DIR
HOST = "127.0.0.1"
PORT = 3001
DEFAULT_ALLOWED_DIR = Path(os.environ.get("MFA_ALLOWED_AUDIO_DIR", str((THIS_DIR.parent.parent / "data" / "projects").resolve())))
MAX_REQUEST_BYTES = 80 * 1024 * 1024


def ensure_extracted_acoustic_model(model_dir: Path) -> Path:
    extracted = model_dir / "acoustic"
    if (extracted / "final.mdl").is_file() and (extracted / "tree").is_file():
        return extracted
    zip_path = model_dir / "quran_hafs_acoustic.zip"
    if not zip_path.is_file():
        raise FileNotFoundError(f"Acoustic model zip not found: {zip_path}")
    tmp_dir = model_dir / f"_extract_{os.getpid()}"
    if tmp_dir.exists():
        shutil.rmtree(tmp_dir, ignore_errors=True)
    tmp_dir.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(zip_path, "r") as zf:
        zf.extractall(tmp_dir)
    inner = tmp_dir / "model"
    src = inner if (inner / "final.mdl").is_file() else tmp_dir
    if not (src / "final.mdl").is_file():
        raise RuntimeError(f"final.mdl missing inside {zip_path}")
    if extracted.exists():
        shutil.rmtree(extracted, ignore_errors=True)
    shutil.move(str(src), str(extracted))
    shutil.rmtree(tmp_dir, ignore_errors=True)
    return extracted


def read_wav_pcm16_mono(wav_path: str) -> Tuple[np.ndarray, int, float]:
    with wave.open(wav_path, "rb") as wf:
        channels = wf.getnchannels()
        sample_rate = wf.getframerate()
        sampwidth = wf.getsampwidth()
        n_frames = wf.getnframes()
        raw = wf.readframes(n_frames)
    if sampwidth != 2:
        raise ValueError(f"Expected 16-bit PCM WAV, got sampwidth={sampwidth}")
    data = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if channels > 1:
        data = data.reshape(-1, channels).mean(axis=1)
    duration = len(data) / float(max(1, sample_rate))
    return data, sample_rate, duration


def trim_pre_pause_tail(
    pcm: np.ndarray,
    sample_rate: int,
    word_start: float,
    word_end: float,
    min_keep_sec: float = 0.08,
) -> float:
    """Gentle signal-side tail trim right before silence (<eps>) where breath/room decay drops >24 dB below speech peak."""
    if word_end - word_start <= 0.28:
        return word_end
    s_idx = max(0, int(round(word_start * sample_rate)))
    e_idx = min(len(pcm), int(round(word_end * sample_rate)))
    if e_idx - s_idx < int(0.15 * sample_rate):
        return word_end

    win = max(1, int(0.02 * sample_rate))  # 20ms frames
    hop = max(1, int(0.01 * sample_rate))  # 10ms hop
    seg = pcm[s_idx:e_idx]
    rms_list: List[float] = []
    for off in range(0, max(1, len(seg) - win + 1), hop):
        chunk = seg[off : off + win]
        rms = float(np.sqrt(np.mean(chunk * chunk) + 1e-12))
        rms_list.append(20.0 * math.log10(rms + 1e-9))
    if len(rms_list) < 5:
        return word_end

    peak_db = float(np.percentile(rms_list, 92))
    threshold_db = peak_db - 24.0
    # Only trim trailing frames consistently below threshold (min 40ms tail preserved after speech)
    last_active = len(rms_list) - 1
    while last_active > 0 and rms_list[last_active] < threshold_db:
        last_active -= 1
    trimmed_end = word_start + min(len(seg) / float(sample_rate), (last_active + 4) * (hop / float(sample_rate)))
    trimmed_end = max(word_start + min_keep_sec, min(word_end, trimmed_end))
    # Never shave more than 350ms off a single word ending
    if word_end - trimmed_end > 0.35:
        trimmed_end = word_end - 0.35
    return round(trimmed_end, 3)


class MfaQuranEngine:
    """Thread-safe wrapper around KalpyAligner + QuranDictMapper."""

    def __init__(self, model_dir: Path):
        t0 = time.monotonic()
        self.model_dir = model_dir
        dict_path = model_dir / "quran_hafs.dict"
        self.acoustic_dir = ensure_extracted_acoustic_model(model_dir)
        self.mapper = QuranDictMapper(str(dict_path))
        self.am = kalpy.models.AcousticModel(str(self.acoustic_dir))

        non_sil = set(self.am.parameters.get("non_silence_phones", []))
        opt_sil = str(self.am.parameters.get("optional_silence_phone", "sil"))
        oov_phone = str(self.am.parameters.get("oov_phone", "spn"))
        phones = non_sil | {opt_sil, oov_phone}

        self.lc = kalpy.fstext.lexicon.LexiconCompiler(
            position_dependent_phones=bool(self.am.parameters.get("position_dependent_phones", False)),
            silence_probability=float(self.am.parameters.get("silence_probability", 0.19)),
            initial_silence_probability=float(self.am.parameters.get("initial_silence_probability", 0.19)),
            final_silence_correction=float(self.am.parameters.get("final_silence_correction", 0.99)),
            final_non_silence_correction=float(self.am.parameters.get("final_non_silence_correction", 0.9)),
            phones=phones,
        )
        self.lc.load_pronunciations(str(dict_path))

        self.aligner_primary = kalpy.aligner.KalpyAligner(
            self.am, self.lc, beam=40, retry_beam=160, boost_silence=1.0
        )
        self.aligner_rescue = kalpy.aligner.KalpyAligner(
            self.am, self.lc, beam=120, retry_beam=400, boost_silence=1.0
        )
        self.phone_count = len(phones)
        self.load_sec = round(time.monotonic() - t0, 3)
        self.lock = threading.Lock()
        self._cmvn_cache: OrderedDict[Tuple[str, int, int], Any] = OrderedDict()
        self._pcm_cache: OrderedDict[Tuple[str, int, int], Tuple[np.ndarray, int, float]] = OrderedDict()

    @staticmethod
    def _rss_mb() -> float:
        try:
            # On Linux ru_maxrss is in KiB
            return round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024.0, 1)
        except Exception:
            return 0.0

    def _get_wav_pcm(self, wav_path: str) -> Tuple[np.ndarray, int, float]:
        try:
            st = os.stat(wav_path)
            cache_key = (wav_path, int(st.st_mtime_ns), int(st.st_size))
            if cache_key in self._pcm_cache:
                self._pcm_cache.move_to_end(cache_key)
                return self._pcm_cache[cache_key]
            loaded = read_wav_pcm16_mono(wav_path)
            self._pcm_cache[cache_key] = loaded
            while len(self._pcm_cache) > 2:
                self._pcm_cache.popitem(last=False)
            return loaded
        except Exception:
            return read_wav_pcm16_mono(wav_path)

    def _get_wav_cmvn(self, wav_path: str, duration: float) -> Any:
        try:
            st = os.stat(wav_path)
            cache_key = (wav_path, int(st.st_mtime_ns), int(st.st_size))
            if cache_key in self._cmvn_cache:
                self._cmvn_cache.move_to_end(cache_key)
                return self._cmvn_cache[cache_key]
            t0 = time.monotonic()
            full_seg = kalpy.utterance.Segment(wav_path, 0.0, max(0.2, duration), 0)
            full_utt = kalpy.utterance.Utterance(full_seg, "")
            full_utt.generate_mfccs(self.am.mfcc_computer)
            cmvn = kalpy.feat.cmvn.CmvnComputer().compute_cmvn_from_features([full_utt.mfccs])
            self._cmvn_cache[cache_key] = cmvn
            while len(self._cmvn_cache) > 4:
                self._cmvn_cache.popitem(last=False)
            print(
                f"[MFA Worker] Computed global CMVN for {duration:.2f}s WAV in {(time.monotonic() - t0)*1000:.0f}ms (rss={self._rss_mb()}MB)",
                flush=True,
            )
            return cmvn
        except Exception as err:
            print(f"[MFA Worker] Global CMVN failed ({err}); continuing without global CMVN", file=sys.stderr, flush=True)
            return None

    def align_request(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        utterances_in = payload.get("utterances")
        if not isinstance(utterances_in, list) or not utterances_in:
            raise ValueError("'utterances' must be a non-empty array.")
        trim_tail = bool(payload.get("trimSilenceTail", True))

        with tempfile.TemporaryDirectory(prefix="mfa_req_") as req_tmp:
            wav_path = self._resolve_wav_path(payload, req_tmp)

            with self.lock:
                pcm, sample_rate, wav_duration = self._get_wav_pcm(wav_path)
                if sample_rate != 16000:
                    raise ValueError(f"Audio must be 16000 Hz mono WAV (received {sample_rate} Hz).")
                global_cmvn = self._get_wav_cmvn(wav_path, wav_duration)

                results: List[Dict[str, Any]] = []
                for idx, item in enumerate(utterances_in):
                    utt_id = str(item.get("id") or f"utt_{idx}")
                    raw_start = float(item.get("startSec", 0.0))
                    raw_end = float(item.get("endSec", wav_duration))
                    start_sec = max(0.0, min(wav_duration - 0.1, raw_start))
                    end_sec = min(wav_duration, max(start_sec + 0.1, raw_end))

                    raw_words = item.get("words")
                    if not isinstance(raw_words, list) or not raw_words:
                        raise ValueError(f"Utterance '{utt_id}' has no words.")

                    tokens_text: List[str] = []
                    verse_positions: List[int] = []
                    display_by_pos: Dict[int, str] = {}
                    for w_i, w_obj in enumerate(raw_words):
                        if isinstance(w_obj, str):
                            wt = w_obj
                            vp = w_i
                        elif isinstance(w_obj, dict):
                            wt = str(w_obj.get("text", "")).strip()
                            vp = int(w_obj.get("versePos", w_i))
                        else:
                            raise ValueError(f"Invalid word entry in utterance '{utt_id}'.")
                        if not strip_waqf(wt):
                            continue
                        tokens_text.append(wt)
                        verse_positions.append(vp)
                        display_by_pos[vp] = wt

                    dict_tokens, attr_positions, unmapped = self.mapper.map_tokens(tokens_text, verse_positions)
                    if unmapped:
                        raise ValueError(f"Unmapped Arabic tokens in utterance '{utt_id}': {unmapped}")
                    if not dict_tokens:
                        raise ValueError(f"Utterance '{utt_id}' produced zero mappable words.")

                    transcript = " ".join(dict_tokens)
                    print(
                        f"[MFA Worker] Aligning '{utt_id}' ({idx + 1}/{len(utterances_in)}): "
                        f"{start_sec:.2f}s->{end_sec:.2f}s ({end_sec - start_sec:.2f}s), "
                        f"{len(dict_tokens)} dict words, rss={self._rss_mb()}MB",
                        flush=True,
                    )
                    t_utt0 = time.monotonic()
                    ctm, beam_used = self._align_single_utterance(
                        utt_id, wav_path, start_sec, end_sec, transcript, global_cmvn
                    )
                    elapsed_ms = round((time.monotonic() - t_utt0) * 1000.0, 1)
                    print(
                        f"[MFA Worker] Aligned '{utt_id}' in {elapsed_ms:.0f}ms "
                        f"(beam={beam_used}, rss={self._rss_mb()}MB)",
                        flush=True,
                    )

                    word_intervals = [w for w in ctm.word_intervals if w.label not in ("<eps>", "")]
                    silences = [
                        {"start": round(float(w.begin), 3), "end": round(float(w.end), 3)}
                        for w in ctm.word_intervals
                        if w.label == "<eps>"
                    ]

                    if len(word_intervals) != len(dict_tokens):
                        raise RuntimeError(
                            f"MFA word alignment length mismatch in '{utt_id}': expected {len(dict_tokens)}, got {len(word_intervals)}"
                        )

                    # Attribute back to canonical verse positions (handling split/merged Mushaf words)
                    by_pos: Dict[int, Dict[str, Any]] = {}
                    ordered_positions: List[int] = []

                    # Check whether a pause (<eps>) immediately follows each word_interval
                    next_is_silence: List[bool] = []
                    all_intervals = list(ctm.word_intervals)
                    non_eps_cursor = 0
                    for wi_idx, wi in enumerate(all_intervals):
                        if wi.label in ("<eps>", ""):
                            continue
                        has_following_sil = (
                            wi_idx + 1 < len(all_intervals)
                            and all_intervals[wi_idx + 1].label == "<eps>"
                            and (float(all_intervals[wi_idx + 1].end) - float(all_intervals[wi_idx + 1].begin)) >= 0.08
                        ) or (wi_idx == len(all_intervals) - 1)
                        next_is_silence.append(has_following_sil)
                        non_eps_cursor += 1

                    for k, wi in enumerate(word_intervals):
                        w_begin = float(wi.begin)
                        w_end = float(wi.end)
                        if trim_tail and k < len(next_is_silence) and next_is_silence[k]:
                            w_end = trim_pre_pause_tail(pcm, sample_rate, w_begin, w_end)

                        raw_phones = [
                            {
                                "phone": str(p.label),
                                "start": round(float(p.begin), 3),
                                "end": round(min(w_end, float(p.end)), 3),
                                "confidence": round(float(p.confidence), 4) if p.confidence is not None else 1.0,
                            }
                            for p in wi.phones
                            if str(p.label) not in ("<eps>", "sil")
                        ]
                        w_conf = float(wi.confidence) if getattr(wi, "confidence", None) is not None else None
                        if w_conf is None or not math.isfinite(w_conf):
                            if raw_phones:
                                w_conf = sum(p["confidence"] for p in raw_phones) / len(raw_phones)
                            else:
                                w_conf = 1.0

                        targets = attr_positions[k]
                        if len(targets) == 1:
                            vp = targets[0]
                            if vp not in by_pos:
                                by_pos[vp] = {
                                    "versePos": vp,
                                    "text": display_by_pos.get(vp, wi.label),
                                    "dictWords": [str(wi.label)],
                                    "start": round(w_begin, 3),
                                    "end": round(w_end, 3),
                                    "confidenceSum": w_conf,
                                    "confidenceCount": 1,
                                    "phones": list(raw_phones),
                                }
                                ordered_positions.append(vp)
                            else:
                                entry = by_pos[vp]
                                entry["dictWords"].append(str(wi.label))
                                entry["start"] = round(min(entry["start"], w_begin), 3)
                                entry["end"] = round(max(entry["end"], w_end), 3)
                                entry["confidenceSum"] += w_conf
                                entry["confidenceCount"] += 1
                                entry["phones"].extend(raw_phones)
                        else:
                            # Merged 2:72 pair: split phones cleanly across both canonical positions
                            mid_p = max(1, len(raw_phones) // len(targets))
                            for t_idx, vp in enumerate(targets):
                                sub_phones = (
                                    raw_phones[t_idx * mid_p : (t_idx + 1) * mid_p]
                                    if t_idx < len(targets) - 1
                                    else raw_phones[t_idx * mid_p :]
                                )
                                s_t = sub_phones[0]["start"] if sub_phones else round(w_begin + (w_end - w_begin) * (t_idx / len(targets)), 3)
                                e_t = sub_phones[-1]["end"] if sub_phones else round(w_begin + (w_end - w_begin) * ((t_idx + 1) / len(targets)), 3)
                                by_pos[vp] = {
                                    "versePos": vp,
                                    "text": display_by_pos.get(vp, wi.label),
                                    "dictWords": [str(wi.label)],
                                    "start": round(s_t, 3),
                                    "end": round(max(s_t + 0.03, e_t), 3),
                                    "confidenceSum": w_conf,
                                    "confidenceCount": 1,
                                    "phones": sub_phones,
                                }
                                ordered_positions.append(vp)

                    aligned_words: List[Dict[str, Any]] = []
                    for vp in ordered_positions:
                        e = by_pos[vp]
                        start_t = round(float(e["start"]), 3)
                        end_t = round(max(start_t + 0.02, float(e["end"])), 3)
                        avg_c = e["confidenceSum"] / max(1, e["confidenceCount"])
                        aligned_words.append(
                            {
                                "versePos": e["versePos"],
                                "text": e["text"],
                                "dictWord": " ".join(e["dictWords"]),
                                "start": start_t,
                                "end": end_t,
                                "duration": round(end_t - start_t, 3),
                                "confidence": round(float(avg_c), 4),
                                "phones": e["phones"],
                            }
                        )

                    # Normalized log-likelihood per frame as objective acoustic fit metric
                    speech_frames = max(1.0, sum(w["duration"] for w in aligned_words) * 100.0)
                    lik = float(getattr(ctm, "likelihood", 0.0) or 0.0)
                    lik_per_frame = round(lik / speech_frames, 3)

                    results.append(
                        {
                            "id": utt_id,
                            "startSec": round(start_sec, 3),
                            "endSec": round(end_sec, 3),
                            "beamUsed": beam_used,
                            "likelihood": round(lik, 2),
                            "likelihoodPerFrame": lik_per_frame,
                            "elapsedMs": elapsed_ms,
                            "words": aligned_words,
                            "silences": silences,
                        }
                    )

                return {
                    "ok": True,
                    "provider": "mfa-quran-hafs",
                    "modelId": "Quran-Lab/mfa-quran-hafs",
                    "wavDurationSec": round(wav_duration, 3),
                    "utterances": results,
                }

    def _align_single_utterance(
        self,
        utt_id: str,
        wav_path: str,
        start_sec: float,
        end_sec: float,
        transcript: str,
        global_cmvn: Any,
    ) -> Tuple[Any, str]:
        seg = kalpy.utterance.Segment(wav_path, start_sec, end_sec, 0)
        utt = kalpy.utterance.Utterance(seg, transcript)
        t0 = time.monotonic()
        try:
            ctm = self.aligner_primary.align_utterance(utt, cmvn=global_cmvn)
            return ctm, "beam40"
        except AlignerError as err:
            print(
                f"[MFA Worker] '{utt_id}' beam40 failed after {(time.monotonic()-t0)*1000:.0f}ms ({err}); retrying beam120",
                file=sys.stderr,
                flush=True,
            )
        # Retry with rescue beam (120 / 400) and utterance-local CMVN fallback if needed
        t1 = time.monotonic()
        try:
            utt_r = kalpy.utterance.Utterance(kalpy.utterance.Segment(wav_path, start_sec, end_sec, 0), transcript)
            ctm = self.aligner_rescue.align_utterance(utt_r, cmvn=global_cmvn)
            return ctm, "beam120"
        except AlignerError as err:
            print(
                f"[MFA Worker] '{utt_id}' beam120 failed after {(time.monotonic()-t1)*1000:.0f}ms ({err}); retrying beam120-local-cmvn",
                file=sys.stderr,
                flush=True,
            )
            utt_local = kalpy.utterance.Utterance(kalpy.utterance.Segment(wav_path, start_sec, end_sec, 0), transcript)
            ctm = self.aligner_rescue.align_utterance(utt_local, cmvn=None)
            return ctm, "beam120-local-cmvn"

    def _resolve_wav_path(self, payload: Dict[str, Any], req_tmp: str) -> str:
        audio_b64 = payload.get("audioBase64")
        if isinstance(audio_b64, str) and audio_b64:
            raw = base64.b64decode(audio_b64, validate=True)
            out_wav = os.path.join(req_tmp, "input.wav")
            with open(out_wav, "wb") as fh:
                fh.write(raw)
            return out_wav

        audio_path = payload.get("audioPath")
        if not isinstance(audio_path, str) or not audio_path.strip():
            raise ValueError("Provide either 'audioPath' or 'audioBase64'.")
        resolved = Path(audio_path).resolve()
        allowed_roots = [DEFAULT_ALLOWED_DIR.resolve()]
        extra = os.environ.get("MFA_EXTRA_ALLOWED_DIR", "").strip()
        if extra:
            allowed_roots.append(Path(extra).resolve())
        if not any(
            str(resolved).startswith(str(root) + os.sep) or resolved == root
            for root in allowed_roots
        ):
            raise PermissionError(f"audioPath must reside inside allowed audio directory.")
        if not resolved.is_file():
            raise FileNotFoundError(f"Audio WAV file not found: {resolved}")
        return str(resolved)


def make_handler(engine: MfaQuranEngine):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:
            return

        def _send_json(self, status: int, body: Dict[str, Any]) -> None:
            raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self) -> None:
            if self.path.split("?", 1)[0] == "/health":
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "modelLoaded": True,
                        "modelId": "Quran-Lab/mfa-quran-hafs",
                        "mfaVersion": "3.4.5",
                        "dictionaryEntries": len(engine.mapper.exact_keys),
                        "phoneCount": engine.phone_count,
                        "loadSec": engine.load_sec,
                    },
                )
                return
            self._send_json(404, {"error": "Not found"})

        def do_POST(self) -> None:
            if self.path.split("?", 1)[0] != "/align":
                self._send_json(404, {"error": "Not found"})
                return
            try:
                content_len = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                self._send_json(400, {"error": "Invalid Content-Length"})
                return
            if content_len <= 0 or content_len > MAX_REQUEST_BYTES:
                self._send_json(413, {"error": "Payload empty or exceeds limit"})
                return
            try:
                raw_body = self.rfile.read(content_len)
                payload = json.loads(raw_body.decode("utf-8"))
                if not isinstance(payload, dict):
                    raise ValueError("Request JSON must be an object.")
                result = engine.align_request(payload)
                self._send_json(200, result)
            except PermissionError as err:
                self._send_json(403, {"error": str(err)})
            except FileNotFoundError as err:
                self._send_json(404, {"error": str(err)})
            except ValueError as err:
                self._send_json(400, {"error": str(err)})
            except Exception as err:
                print(f"[MFA Worker] /align error: {err}", file=sys.stderr, flush=True)
                traceback.print_exc(file=sys.stderr)
                sys.stderr.flush()
                self._send_json(500, {"error": f"MFA alignment failed: {err}"})

    return Handler


def main() -> None:
    print(
        f"[MFA Worker] pid={os.getpid()} loading Quran-Lab/mfa-quran-hafs from {MODEL_DIR} "
        f"(OMP={os.environ.get('OMP_NUM_THREADS', 'default')}, OPENBLAS={os.environ.get('OPENBLAS_NUM_THREADS', 'default')})...",
        flush=True,
    )
    engine = MfaQuranEngine(MODEL_DIR)
    print(
        f"[MFA Worker] Ready in {engine.load_sec}s ({len(engine.mapper.exact_keys)} dict words, "
        f"{engine.phone_count} phones, rss={engine._rss_mb()}MB) on http://{HOST}:{PORT}",
        flush=True,
    )
    server = ThreadingHTTPServer((HOST, PORT), make_handler(engine))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
