"""RL / Contextual Bandit Policy Selector for File-Bin.

Samples file bytes at OS-page / CPU-cache-line boundaries to compute fast
information-theoretic features (Shannon entropy, byte-distribution, container
type, batch similarity) and uses an online Contextual Bandit (LinUCB-style
ridge regression) to choose the optimal packing strategy:
  - file ordering (basis selection)
  - (window_size, min_match, smart_unwrap)
"""

from __future__ import annotations

import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Tuple


@dataclass(frozen=True)
class PackingAction:
    """A discrete packing strategy arm."""

    name: str
    window_size: int
    min_match: int
    smart_unwrap: bool


DEFAULT_ACTIONS: Tuple[PackingAction, ...] = (
    PackingAction("fine_unwrap", window_size=8, min_match=8, smart_unwrap=True),
    PackingAction("fine_raw", window_size=8, min_match=8, smart_unwrap=False),
    PackingAction("balanced_unwrap", window_size=12, min_match=24, smart_unwrap=True),
    PackingAction("balanced_raw", window_size=12, min_match=24, smart_unwrap=False),
    PackingAction("coarse_raw", window_size=16, min_match=64, smart_unwrap=False),
)

FEATURE_DIM = 7


def _sample_bytes(data: bytes, sample_cap: int = 16_384) -> bytes:
    """Sample start, middle, and end pages (4 KB each) for O(1) feature extraction."""
    n = len(data)
    if n <= sample_cap:
        return data
    chunk = sample_cap // 3
    mid = n // 2 - chunk // 2
    return data[:chunk] + data[mid : mid + chunk] + data[-chunk:]


def shannon_entropy(data: bytes) -> float:
    """Compute Shannon entropy in bits per byte [0.0, 8.0]."""
    if not data:
        return 0.0
    counts = [0] * 256
    for b in data:
        counts[b] += 1
    n = len(data)
    ent = 0.0
    for c in counts:
        if c:
            p = c / n
            ent -= p * math.log2(p)
    return ent


def extract_batch_features(files: Sequence[Tuple[str, bytes]]) -> List[float]:
    """Extract normalized 7-D state vector for a batch of files."""
    if not files:
        return [1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]

    total_bytes = sum(len(d) for _, d in files)
    avg_ent = 0.0
    ascii_ratio = 0.0
    container_ratio = 0.0
    ext_counts: Dict[str, int] = {}

    for name, data in files:
        sample = _sample_bytes(data)
        w = max(1, len(data))
        avg_ent += (shannon_entropy(sample) / 8.0) * w
        if sample:
            printable = sum(1 for b in sample if 32 <= b <= 126 or b in (9, 10, 13))
            ascii_ratio += (printable / len(sample)) * w
        if data.startswith((b"%PDF-", b"PK\x03\x04", b"\x89PNG\r\n\x1a\n")):
            container_ratio += w
        ext = Path(name).suffix.lower()
        ext_counts[ext] = ext_counts.get(ext, 0) + 1

    denom = max(1, total_bytes)
    norm_ent = avg_ent / denom
    norm_ascii = ascii_ratio / denom
    norm_container = container_ratio / denom
    same_ext_ratio = max(ext_counts.values()) / len(files)
    log_size = min(1.0, math.log10(max(1, total_bytes) + 1) / 9.0)  # ~1 GB -> 1.0
    log_count = min(1.0, math.log2(len(files) + 1) / 10.0)

    return [
        1.0,  # bias
        norm_ent,
        norm_ascii,
        norm_container,
        same_ext_ratio,
        log_size,
        log_count,
    ]


def order_files_for_union_pool(files: Sequence[Tuple[str, bytes]]) -> List[Tuple[str, bytes]]:
    """Order files so lower-entropy, larger anchor files enter the Union Pool first."""
    scored: List[Tuple[float, int, str, bytes]] = []
    for idx, (name, data) in enumerate(files):
        ent = shannon_entropy(_sample_bytes(data))
        # Prefer lower entropy first, then larger size as basis anchor
        score = ent - 0.15 * math.log10(len(data) + 1)
        scored.append((score, idx, name, data))
    scored.sort(key=lambda t: (t[0], t[1]))
    return [(name, data) for _, _, name, data in scored]


class ContextualBanditPolicy:
    """Online linear contextual bandit (diagonal LinUCB) for packing strategy selection."""

    def __init__(
        self,
        actions: Tuple[PackingAction, ...] = DEFAULT_ACTIONS,
        alpha: float = 0.25,
        policy_path: Optional[Path] = None,
    ) -> None:
        self.actions = actions
        self.alpha = alpha
        self.policy_path = policy_path
        # Diagonal ridge approximation per arm: A_diag (sum x_i^2 + 1), b (sum r * x_i)
        self.a_diag: Dict[str, List[float]] = {a.name: [1.0] * FEATURE_DIM for a in actions}
        self.b_vec: Dict[str, List[float]] = {a.name: [0.0] * FEATURE_DIM for a in actions}
        self.pulls: Dict[str, int] = {a.name: 0 for a in actions}
        self._init_priors()
        if policy_path and policy_path.exists():
            self.load(policy_path)

    def _init_priors(self) -> None:
        """Seed sensible information-theoretic priors before online experience."""
        # fine_unwrap: great for low-entropy / same-type containers
        self.b_vec["fine_unwrap"] = [0.20, -0.35, 0.25, 0.30, 0.25, -0.10, 0.20]
        # fine_raw: great for small/text/code without containers
        self.b_vec["fine_raw"] = [0.18, -0.30, 0.30, -0.15, 0.20, -0.10, 0.15]
        # balanced_unwrap: medium files with containers
        self.b_vec["balanced_unwrap"] = [0.15, -0.15, 0.10, 0.25, 0.20, 0.05, 0.10]
        # balanced_raw: medium binaries
        self.b_vec["balanced_raw"] = [0.12, 0.05, 0.05, -0.10, 0.10, 0.10, 0.05]
        # coarse_raw: large / high-entropy files
        self.b_vec["coarse_raw"] = [0.10, 0.50, -0.25, 0.15, -0.10, 0.35, 0.0]

    def select_action(self, features: Sequence[float]) -> PackingAction:
        """Pick the arm with highest UCB score for the given state features."""
        best_action = self.actions[0]
        best_score = -float("inf")
        for action in self.actions:
            a_d = self.a_diag[action.name]
            b_v = self.b_vec[action.name]
            mean = sum((b_v[i] / a_d[i]) * features[i] for i in range(FEATURE_DIM))
            uncert = math.sqrt(sum((features[i] ** 2) / a_d[i] for i in range(FEATURE_DIM)))
            score = mean + self.alpha * uncert
            if score > best_score:
                best_score = score
                best_action = action
        return best_action

    def update(self, action_name: str, features: Sequence[float], reward: float) -> None:
        """Update bandit weights with observed reward in [-1.0, 1.0]."""
        if action_name not in self.a_diag:
            return
        a_d = self.a_diag[action_name]
        b_v = self.b_vec[action_name]
        for i in range(FEATURE_DIM):
            a_d[i] += features[i] * features[i]
            b_v[i] += reward * features[i]
        self.pulls[action_name] = self.pulls.get(action_name, 0) + 1
        if self.policy_path:
            self.save(self.policy_path)

    def save(self, path: Path) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "alpha": self.alpha,
            "a_diag": self.a_diag,
            "b_vec": self.b_vec,
            "pulls": self.pulls,
        }
        path.write_text(json.dumps(payload, indent=2), encoding="utf-8")

    def load(self, path: Path) -> None:
        payload = json.loads(path.read_text(encoding="utf-8"))
        for name in self.a_diag:
            if name in payload.get("a_diag", {}):
                self.a_diag[name] = list(payload["a_diag"][name])
            if name in payload.get("b_vec", {}):
                self.b_vec[name] = list(payload["b_vec"][name])
            if name in payload.get("pulls", {}):
                self.pulls[name] = int(payload["pulls"][name])
