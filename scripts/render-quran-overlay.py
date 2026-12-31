#!/usr/bin/env python3
"""Render accurately shaped Arabic/English Quran overlays using Pillow + RAQM."""
from __future__ import annotations
import json
import math
import sys
from pathlib import Path
from typing import Any
from PIL import Image, ImageDraw, ImageFilter, ImageFont, features


def require_raqm() -> None:
    if not features.check("raqm"):
        raise RuntimeError(
            "Pillow was installed without libraqm/HarfBuzz support. Install a Pillow wheel "
            "with RAQM enabled; the Quran Arabic font must be shaped before rendering."
        )


def text_width(draw: ImageDraw.ImageDraw, text: str, font: ImageFont.FreeTypeFont,
               direction: str, language: str) -> float:
    return float(draw.textlength(text, font=font, direction=direction, language=language))


def wrap_balanced_text(draw: ImageDraw.ImageDraw, text: str, font: ImageFont.FreeTypeFont,
                       max_width: int, direction: str, language: str) -> list[str]:
    words = text.split()
    if not words:
        return [""]
    lines: list[str] = []
    current = words[0]
    for word in words[1:]:
        candidate = current + " " + word
        if text_width(draw, candidate, font, direction, language) <= max_width:
            current = candidate
        else:
            lines.append(current)
            current = word
    lines.append(current)

    line_count = len(lines)
    if line_count <= 1 or len(words) <= 2:
        return lines

    if line_count == 2:
        best_split = -1
        best_score = float("inf")
        for i in range(1, len(words)):
            a = " ".join(words[:i])
            b = " ".join(words[i:])
            wa = text_width(draw, a, font, direction, language)
            wb = text_width(draw, b, font, direction, language)
            if wa > max_width or wb > max_width:
                continue
            orphan_penalty = max_width * 0.45 if (len(words) - i == 1 and i > 1) else 0.0
            score = abs(wa - wb) + orphan_penalty
            if score < best_score:
                best_score = score
                best_split = i
        if best_split > 0:
            return [" ".join(words[:best_split]), " ".join(words[best_split:])]

    if line_count == 3 and len(words) >= 4:
        best_i, best_j = -1, -1
        best_score = float("inf")
        for i in range(1, len(words) - 1):
            a = " ".join(words[:i])
            wa = text_width(draw, a, font, direction, language)
            if wa > max_width:
                break
            for j in range(i + 1, len(words)):
                b = " ".join(words[i:j])
                c = " ".join(words[j:])
                wb = text_width(draw, b, font, direction, language)
                wc = text_width(draw, c, font, direction, language)
                if wb > max_width or wc > max_width:
                    continue
                orphan_penalty = max_width * 0.45 if (len(words) - j == 1) else 0.0
                score = (max(wa, wb, wc) - min(wa, wb, wc)) + orphan_penalty
                if score < best_score:
                    best_score = score
                    best_i, best_j = i, j
        if best_i > 0 and best_j > best_i:
            return [
                " ".join(words[:best_i]),
                " ".join(words[best_i:best_j]),
                " ".join(words[best_j:]),
            ]

    return lines


def measure_lines(draw: ImageDraw.ImageDraw, lines: list[str], font: ImageFont.FreeTypeFont,
                  direction: str, language: str, line_height: float) -> tuple[int, list[int]]:
    heights: list[int] = []
    for line in lines:
        box = draw.textbbox((0, 0), line, font=font, direction=direction, language=language, stroke_width=1)
        heights.append(max(1, box[3] - box[1]))
    return int(math.ceil(len(lines) * line_height)), heights


def parse_hex_rgba(value: Any, fallback: tuple[int, int, int, int] = (255, 255, 255, 255)) -> tuple[int, int, int, int]:
    if not isinstance(value, str):
        return fallback
    s = value.strip().lstrip("#")
    if len(s) != 6:
        return fallback
    try:
        return (int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16), 255)
    except ValueError:
        return fallback


def make_frame(req: dict[str, Any], segment: dict[str, Any], out_path: Path) -> dict[str, Any]:
    width = int(req["width"])
    height = int(req["height"])
    background_mode = str(req.get("backgroundMode", "original"))
    rs = req.get("renderSettings") or {}
    arabic_scale = max(0.60, min(1.50, float(rs.get("arabicSizeScale", 1.00))))
    english_scale = max(0.50, min(1.50, float(rs.get("englishSizeScale", 0.95))))
    line_gap_base = max(2.0, min(48.0, float(rs.get("lineGapPx", 12))))
    vertical_pos_pct = max(18.0, min(82.0, float(rs.get("verticalPositionPct", 50))))
    english_max_width_pct = max(48.0, min(94.0, float(rs.get("englishMaxWidthPct", 67))))
    english_case = str(rs.get("englishCase", "original")).lower()
    show_english = bool(rs.get("showEnglish", True))
    show_ayah_setting = bool(rs.get("showAyahNumber", True))
    text_rgba = parse_hex_rgba(rs.get("textColor", "#FFFFFF"))
    en_color_mode = str(rs.get("englishColorMode", "match")).lower()
    if en_color_mode == "pure-white":
        en_rgba = (255, 255, 255, 255)
    elif en_color_mode == "muted-silver":
        en_rgba = (203, 213, 225, 255)
    elif en_color_mode == "soft-gold":
        en_rgba = (232, 212, 162, 255)
    else:
        en_rgba = text_rgba
    shadow_strength = max(0.0, min(2.0, float(rs.get("textShadowStrength", 1.35))))
    stroke_scale = max(0.0, min(2.5, float(rs.get("textStrokeWidthScale", 1.0))))

    arabic_path = str(req["arabicFont"])
    english_path = str(req["englishFont"])
    arabic_text = str(segment["arabic"]).strip()
    show_ayah_num = show_ayah_setting and bool(segment.get("isAyahEnd", True))
    ayah_num = str(segment["ayah"]).translate(str.maketrans("0123456789", "٠١٢٣٤٥٦٧٨٩"))
    display_arabic = f"{arabic_text}\u00A0{ayah_num}" if show_ayah_num else arabic_text
    english_text = str(segment["english"]).strip() if show_english else ""
    if english_case == "lowercase":
        english_text = english_text.lower()
    elif english_case == "uppercase":
        english_text = english_text.upper()

    canvas = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    draw = ImageDraw.Draw(canvas)
    is_portrait = height >= width
    max_arabic_width = int(width * 0.80)
    portrait_budget = min(english_max_width_pct, 67.0) if english_max_width_pct <= 78.0 else english_max_width_pct
    en_pct = portrait_budget if is_portrait else min(76.0, portrait_budget - 4.0)
    max_english_width = int(width * (en_pct / 100.0))

    base_arabic_raw = max(18, round(width * 0.040)) if is_portrait else max(28, round(min(width * 0.082, height * 0.096)))
    base_english_raw = max(14, round(width * 0.044)) if is_portrait else max(16, round(min(width * 0.030, height * 0.038)))
    base_arabic_size = max(20, round(base_arabic_raw * arabic_scale))
    base_english_size = max(10, round(base_english_raw * english_scale))
    min_arabic_size = max(16, round(base_arabic_size * 0.65))
    min_english_size = max(10, round(base_english_size * 0.70))
    max_group_height = int(height * 0.72)
    max_en_lines_target = 4 if is_portrait else 3
    resolution_scale = min(width, height) / 720.0

    ar_size = base_arabic_size

    en_size = base_english_size
    chosen: tuple[Any, ...] | None = None
    while True:
        ar_font = ImageFont.truetype(arabic_path, ar_size, layout_engine=ImageFont.Layout.RAQM)
        en_font = ImageFont.truetype(english_path, en_size, layout_engine=ImageFont.Layout.RAQM)
        ar_lines = wrap_balanced_text(draw, display_arabic, ar_font, max_arabic_width, "rtl", "ar")
        en_lines = wrap_balanced_text(draw, english_text, en_font, max_english_width, "ltr", "en")
        ar_line_step = round(ar_size * 1.32)
        en_line_step = round(en_size * 1.30)
        ar_height, ar_heights = measure_lines(draw, ar_lines, ar_font, "rtl", "ar", ar_line_step)
        en_height, en_heights = measure_lines(draw, en_lines, en_font, "ltr", "en", en_line_step)
        gap = max(2, round(line_gap_base * resolution_scale))
        group_height = ar_height + gap + en_height
        chosen = (ar_font, en_font, ar_lines, en_lines, ar_line_step, en_line_step, ar_heights, en_heights, group_height, gap, ar_size, en_size)

        too_tall = group_height > max_group_height
        too_many_en_lines = len(en_lines) > max_en_lines_target and en_size > min_english_size
        if (not too_tall and not too_many_en_lines) or (ar_size <= min_arabic_size and en_size <= min_english_size):
            break
        if too_many_en_lines:
            en_size = max(min_english_size, en_size - 1)
        else:
            ar_size = max(min_arabic_size, ar_size - max(1, int(base_arabic_size * 0.04)))
            en_size = max(min_english_size, en_size - max(1, int(base_english_size * 0.04)))
        if ar_size == min_arabic_size and en_size == min_english_size:
            break

    assert chosen is not None
    ar_font, en_font, ar_lines, en_lines, ar_step, en_step, ar_heights, en_heights, group_height, gap, ar_size, en_size = chosen

    if (not is_portrait) and ar_size < round(en_size * 1.45):
        en_size = max(min_english_size, int(ar_size / 1.5))
        en_font = ImageFont.truetype(english_path, en_size, layout_engine=ImageFont.Layout.RAQM)
        en_lines = wrap_balanced_text(draw, english_text, en_font, max_english_width, "ltr", "en")
        en_step = round(en_size * 1.30)
        en_height, en_heights = measure_lines(draw, en_lines, en_font, "ltr", "en", en_step)
        group_height = len(ar_lines) * ar_step + gap + en_height

    center_target_y = height * (vertical_pos_pct / 100.0)
    top = max(int(height * 0.05), min(int(height * 0.94 - group_height), int(center_target_y - group_height / 2)))
    center_x = width // 2
    use_shadow_layer = background_mode == "original" and shadow_strength > 0.02
    use_stroke = background_mode == "original" and stroke_scale > 0.02 and (shadow_strength > 0.02 or stroke_scale > 0.02)
    ar_stroke = (
        max(1 if stroke_scale >= 0.5 else 0, round(min(width, height) * 0.0020 * max(0.2, shadow_strength) * stroke_scale))
        if use_stroke else 0
    )
    en_stroke = (
        max(1 if stroke_scale >= 0.5 else 0, round(min(width, height) * 0.0017 * max(0.2, shadow_strength) * stroke_scale))
        if use_stroke else 0
    )

    if use_shadow_layer:
        shadow_layer = Image.new("RGBA", (width, height), (0, 0, 0, 0))
        sdraw = ImageDraw.Draw(shadow_layer)
        shadow_dy = max(1, round(min(width, height) * 0.0028 * min(1.5, shadow_strength)))
        shadow_fill_alpha = min(235, round(155 * shadow_strength))
        shadow_stroke_alpha = min(225, round(130 * shadow_strength))
        sy = top
        for line in ar_lines:
            sdraw.text((center_x, sy + ar_step / 2 + shadow_dy), line, font=ar_font, fill=(0, 0, 0, shadow_fill_alpha),
                       anchor="mm", direction="rtl", language="ar", stroke_width=ar_stroke + 1 if ar_stroke > 0 else 1,
                       stroke_fill=(0, 0, 0, shadow_stroke_alpha))
            sy += ar_step
        sy += gap
        for line in en_lines:
            sdraw.text((center_x, sy + en_step / 2 + shadow_dy), line, font=en_font, fill=(0, 0, 0, shadow_fill_alpha),
                       anchor="mm", direction="ltr", language="en", stroke_width=en_stroke + 1 if en_stroke > 0 else 1,
                       stroke_fill=(0, 0, 0, shadow_stroke_alpha))
            sy += en_step
        shadow_layer = shadow_layer.filter(ImageFilter.GaussianBlur(radius=max(1.5, min(width, height) * 0.003 * min(1.4, shadow_strength))))
        canvas = Image.alpha_composite(canvas, shadow_layer)
        draw = ImageDraw.Draw(canvas)

    outline_alpha = min(235, round(175 * max(0.4, shadow_strength))) if use_stroke else 0
    y = top
    for line in ar_lines:
        center_y = y + ar_step / 2
        draw.text((center_x, center_y), line, font=ar_font, fill=text_rgba,
                  anchor="mm", direction="rtl", language="ar", stroke_width=ar_stroke,
                  stroke_fill=(0, 0, 0, outline_alpha))
        y += ar_step
    y += gap
    for line in en_lines:
        center_y = y + en_step / 2
        draw.text((center_x, center_y), line, font=en_font, fill=en_rgba,
                  anchor="mm", direction="ltr", language="en", stroke_width=en_stroke,
                  stroke_fill=(0, 0, 0, outline_alpha))
        y += en_step

    canvas.save(out_path, format="PNG", optimize=True)
    return {
        "isAyahEnd": show_ayah_num,
        "arabicFontSize": ar_size,
        "englishFontSize": en_size,
        "arabicLines": len(ar_lines),
        "englishLines": len(en_lines),
        "groupHeight": group_height,
        "fitsScreen": group_height <= max_group_height,
    }


def ffconcat_quote(value: str) -> str:
    return value.replace("\\", "\\\\").replace("'", "'\\''")


def main() -> int:
    if len(sys.argv) != 2:
        print("Usage: render-quran-overlay.py request.json", file=sys.stderr)
        return 2
    require_raqm()
    request_path = Path(sys.argv[1]).resolve()
    req = json.loads(request_path.read_text(encoding="utf-8"))
    width, height = int(req["width"]), int(req["height"])
    duration = float(req["duration"])
    output_dir = Path(req["outputDir"]).resolve()
    output_dir.mkdir(parents=True, exist_ok=True)
    blank_path = output_dir / "blank.png"
    Image.new("RGBA", (width, height), (0, 0, 0, 0)).save(blank_path, format="PNG", optimize=True)

    raw_segments = sorted(req.get("segments", []), key=lambda item: (float(item["start"]), float(item["end"])))
    segments: list[dict[str, Any]] = []
    for seg in raw_segments:
        s = max(0.0, min(duration, float(seg["start"])))
        e = max(s, min(duration, float(seg["end"])))
        if e - s < 0.12:
            continue
        segments.append({**seg, "start": s, "end": e})
    for idx in range(len(segments) - 1):
        gap = segments[idx + 1]["start"] - segments[idx]["end"]
        if segments[idx]["end"] > segments[idx + 1]["start"]:
            segments[idx]["end"] = max(segments[idx]["start"] + 0.12, segments[idx + 1]["start"])
        elif 0 < gap <= 0.85:
            segments[idx]["end"] = segments[idx + 1]["start"]

    timeline: list[tuple[Path, float]] = []
    cursor = 0.0
    layout_info: list[dict[str, Any]] = []
    for segment in segments:
        start = max(cursor, float(segment["start"]))
        end = min(duration, float(segment["end"]))
        if end - start < 0.12:
            continue
        if start > cursor + 0.02:
            timeline.append((blank_path, start - cursor))
        span = end - start
        frame_index = len(layout_info)
        frame_path = output_dir / f"ayah-{frame_index:04d}.png"
        metrics = make_frame(req, segment, frame_path)
        timeline.append((frame_path, span))
        layout_info.append({
            "surah": segment.get("surah"),
            "ayah": segment.get("ayah"),
            "start": round(start, 3),
            "end": round(end, 3),
            "frameFile": frame_path.name,
            **metrics,
        })
        cursor = end
    if not layout_info:
        raise RuntimeError("No usable Ayah segments were available to render.")
    timeline.append((blank_path, max(0.04, duration - cursor)))
    timeline.append((blank_path, 0.04))

    concat_path = output_dir / "overlay.ffconcat"
    lines = ["ffconcat version 1.0"]
    for image_path, span in timeline:
        lines.append(f"file '{ffconcat_quote(str(image_path))}'")
        lines.append("option framerate 1000")
        lines.append(f"duration {max(0.001, span):.6f}")
    concat_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    (output_dir / "layout-report.json").write_text(json.dumps(layout_info, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"timeline": str(concat_path), "frames": len(layout_info), "segments": len(layout_info), "layout": layout_info}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(f"Arabic overlay renderer failed: {exc}", file=sys.stderr)
        raise SystemExit(1)
