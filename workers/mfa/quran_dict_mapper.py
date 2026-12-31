"""Maps canonical KFGQPC Uthmani Quran tokens (`data/quran/ar.json`) to keys in
Quran-Lab's `quran_hafs.dict` with zero out-of-vocabulary tokens.
"""

from __future__ import annotations

import os
import re
import unicodedata
from typing import Dict, List, Optional, Tuple


WAQF_RE = re.compile(r"[\u06D6-\u06DC\u06DE\u06E9\u06DD]")
DIACRITIC_STRIP_RE = re.compile(r"[\u064B-\u065F\u0670\u06D6-\u06ED\u08D3-\u08FF\u0640]")

# Six Mushaf boundary forms in KFGQPC ar.json where one/two display tokens split or merge relative
# to quran_hafs.dict entries. Preserves exact canonical versePos attribution.
SPLIT_TOKEN_MAP: Dict[str, List[str]] = {
    "لَّوۡمَا": ["لَوْ", "مَا"],
    "لَّوْمَا": ["لَوْ", "مَا"],
    "مَالِيَ": ["مَا", "لِىَ"],
    "وَمَالِيَ": ["وَمَا", "لِىَ"],
    "وَمَامِنَّآ": ["وَمَا", "مِنَّآ"],
    "مَامِنَّا": ["مَا", "مِنَّا"],
}

MERGED_PAIR_MAP: Dict[Tuple[str, str], str] = {
    ("فَٱدَّـٰرَ", "ٰٔتُمۡ"): "فَٱدَّٰرَْٰٔتُمْ",
    ("فَٱدَّـٰرَ", "ٰٔتُمْ"): "فَٱدَّٰرَْٰٔتُمْ",
}


def strip_waqf(text: str) -> str:
    return WAQF_RE.sub("", text).strip()


def canon_diacritic(word: str) -> str:
    w = unicodedata.normalize("NFKC", strip_waqf(word))
    w = w.replace("\u06E1", "\u0652")  # Uthmani sukun -> Arabic sukun
    w = w.replace("\u065E", "\u064C")  # Fatha with two dots / dammatan compatibility
    w = w.replace("\u06E4", "\u0653")  # High maddah -> maddah
    w = w.replace("\u064A", "\u0649")  # Dotted ya -> dotless alif maksura (dict convention)
    w = w.replace("\u06CC", "\u0649")
    w = w.replace("\u06DF", "\u0652")  # Small high rounded zero -> sukun fallback
    w = w.replace("\u06E0", "\u0652")
    return w


def canon_skeleton(word: str) -> str:
    w = unicodedata.normalize("NFKC", strip_waqf(word))
    w = DIACRITIC_STRIP_RE.sub("", w)
    w = re.sub(r"[أإآٱ]", "ا", w)
    w = w.replace("ؤ", "و").replace("ئ", "ي")
    w = w.replace("ى", "ي").replace("ی", "ي")
    w = w.replace("ك", "ك").replace("ک", "ك")
    w = w.replace("ة", "ه")
    w = re.sub(r"[^\u0621-\u064A]", "", w)
    return w


class QuranDictMapper:
    """Fast O(1) lookup mapping any canonical Quran word to exact `quran_hafs.dict` word keys."""

    def __init__(self, dict_path: str):
        if not os.path.isfile(dict_path):
            raise FileNotFoundError(f"MFA pronunciation dictionary not found: {dict_path}")
        self.dict_path = dict_path
        self.exact_keys: set[str] = set()
        self.by_canon_diacritic: Dict[str, str] = {}
        self.by_no_tatweel_diacritic: Dict[str, str] = {}
        self.by_relaxed_diacritic: Dict[str, str] = {}
        self.by_skeleton: Dict[str, List[str]] = {}

        with open(dict_path, "r", encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if not line or line.startswith("#"):
                    continue
                word = line.split(None, 1)[0]
                if word in self.exact_keys:
                    continue
                self.exact_keys.add(word)

                cd = canon_diacritic(word)
                self.by_canon_diacritic.setdefault(cd, word)
                self.by_no_tatweel_diacritic.setdefault(cd.replace("\u0640", ""), word)
                relaxed = re.sub(r"[\u0640\u0652\u0653\u0670]", "", cd)
                self.by_relaxed_diacritic.setdefault(relaxed, word)

                sk = canon_skeleton(word)
                if sk:
                    self.by_skeleton.setdefault(sk, []).append(word)

    def map_single_token(self, token: str) -> Optional[str]:
        clean = strip_waqf(token)
        if not clean:
            return None
        if clean in self.exact_keys:
            return clean
        if clean.replace("\u0640", "") in self.exact_keys:
            return clean.replace("\u0640", "")

        cd = canon_diacritic(clean)
        if cd in self.by_canon_diacritic:
            return self.by_canon_diacritic[cd]
        no_tat = cd.replace("\u0640", "")
        if no_tat in self.by_no_tatweel_diacritic:
            return self.by_no_tatweel_diacritic[no_tat]

        relaxed = re.sub(r"[\u0640\u0652\u0653\u0670]", "", cd)
        if relaxed in self.by_relaxed_diacritic:
            return self.by_relaxed_diacritic[relaxed]

        sk = canon_skeleton(clean)
        candidates = self.by_skeleton.get(sk)
        if not candidates:
            return None
        if len(candidates) == 1:
            return candidates[0]

        # Score candidates by longest common subsequence / shared diacritics with cd
        best = candidates[0]
        best_score = -1.0
        cd_chars = set(cd)
        for cand in candidates:
            cand_cd = canon_diacritic(cand)
            if cand_cd == cd:
                return cand
            shared = sum(1 for c in cand_cd if c in cd_chars)
            len_pen = abs(len(cand_cd) - len(cd)) * 0.25
            score = shared - len_pen
            if score > best_score:
                best_score = score
                best = cand
        return best

    def map_tokens(
        self,
        tokens: List[str],
        verse_positions: Optional[List[int]] = None,
    ) -> Tuple[List[str], List[List[int]], List[str]]:
        """Maps a list of canonical Uthmani display tokens to `(dict_tokens, attr_positions, unmapped)`.
        `attr_positions[k]` contains the `verse_positions` entries corresponding to `dict_tokens[k]`.
        """
        if verse_positions is None:
            verse_positions = list(range(len(tokens)))
        if len(verse_positions) != len(tokens):
            raise ValueError("verse_positions length must match tokens length")

        dict_tokens: List[str] = []
        attr_positions: List[List[int]] = []
        unmapped: List[str] = []

        i = 0
        while i < len(tokens):
            raw = strip_waqf(tokens[i])
            pos = verse_positions[i]
            if not raw:
                i += 1
                continue

            if i + 1 < len(tokens):
                next_raw = strip_waqf(tokens[i + 1])
                pair_key = (raw, next_raw)
                pair_nfkc = (unicodedata.normalize("NFKC", raw), unicodedata.normalize("NFKC", next_raw))
                merged_target = MERGED_PAIR_MAP.get(pair_key) or MERGED_PAIR_MAP.get(pair_nfkc)
                if merged_target and merged_target in self.exact_keys:
                    dict_tokens.append(merged_target)
                    attr_positions.append([pos, verse_positions[i + 1]])
                    i += 2
                    continue

            split_targets = SPLIT_TOKEN_MAP.get(raw) or SPLIT_TOKEN_MAP.get(unicodedata.normalize("NFKC", raw))
            if split_targets:
                resolved_splits = [t if t in self.exact_keys else self.map_single_token(t) for t in split_targets]
                if all(resolved_splits):
                    for rt in resolved_splits:
                        dict_tokens.append(rt)  # type: ignore[arg-type]
                        attr_positions.append([pos])
                    i += 1
                    continue

            mapped = self.map_single_token(raw)
            if mapped:
                dict_tokens.append(mapped)
                attr_positions.append([pos])
            else:
                unmapped.append(raw)
            i += 1

        return dict_tokens, attr_positions, unmapped
