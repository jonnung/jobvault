"""플러그인 판 정보 — 게이트웨이가 실제로 불러온 판과 디스크의 판을 견준다.

플러그인은 checkout을 가리키는 심링크라서 main을 받으면 디스크 판은 바로 바뀌지만, 게이트웨이를
재시작하기 전까지는 옛 코드가 돈다. 이 모듈은 처음 import될 때 판을 잡아 두고(loaded()),
`disk()`는 부를 때마다 다시 읽는다. 둘이 다르면 stale이다. 표준 라이브러리만 쓴다.
"""

from __future__ import annotations

import re
import subprocess
from datetime import datetime
from pathlib import Path
from typing import Any

PACKAGE_DIR = Path(__file__).resolve().parent  # 심링크를 푼 실제 패키지 폴더
GIT_TIMEOUT = 2.0  # 초. git이 느려도 /health를 오래 붙잡지 않는다

_VERSION_LINE = re.compile(r"""^version\s*:\s*["']?([^"'#\s]+)["']?\s*(?:#.*)?$""")


def parse_version(text: str) -> str | None:
    """plugin.yaml 텍스트의 최상위 `version:` 줄 하나만 읽는다(PyYAML에 기대지 않는다)."""
    for line in text.splitlines():
        match = _VERSION_LINE.match(line)  # 들여쓴 줄은 최상위 키가 아니므로 걸러진다
        if match:
            return match.group(1)
    return None


def read_version(package_dir: Path | None = None) -> str | None:
    try:
        text = ((package_dir or PACKAGE_DIR) / "plugin.yaml").read_text(encoding="utf-8")
    except OSError:
        return None
    return parse_version(text)


def read_commit(package_dir: Path | None = None) -> str | None:
    """플러그인 폴더를 마지막으로 바꾼 커밋(`git log -1 --format=%h -- .`). 저장소의 다른 커밋은 무시한다.

    git이 없거나 실패하거나 출력이 비면 None."""
    try:
        done = subprocess.run(
            ["git", "-C", str(package_dir or PACKAGE_DIR), "log", "-1", "--format=%h", "--", "."],
            capture_output=True,
            text=True,
            timeout=GIT_TIMEOUT,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    out = done.stdout.strip()
    return out if done.returncode == 0 and out else None


def disk(package_dir: Path | None = None) -> dict[str, str | None]:
    """지금 디스크에 있는 판. 부를 때마다 다시 읽는다."""
    return {"version": read_version(package_dir), "commit": read_commit(package_dir)}


def _snapshot() -> dict[str, Any]:
    now = disk()
    return {**now, "loadedAt": datetime.now().astimezone().isoformat(timespec="seconds")}


_LOADED = _snapshot()  # 모듈을 처음 import한 시점의 판으로 고정한다


def loaded() -> dict[str, Any]:
    """이 프로세스가 불러온 판: {version, commit, loadedAt}."""
    return dict(_LOADED)


def is_stale(loaded_: dict[str, Any], disk_: dict[str, Any]) -> bool:
    """version이나 commit이 다르면 True. 한쪽이 None인 칸은 비교하지 않는다."""
    for key in ("version", "commit"):
        a, b = loaded_.get(key), disk_.get(key)
        if a is not None and b is not None and a != b:
            return True
    return False


def info() -> dict[str, Any]:
    """`/health`에 싣는 `plugin` 값."""
    now = disk()
    mine = loaded()
    return {**mine, "disk": now, "stale": is_stale(mine, now)}


def label(info_: dict[str, Any] | None = None) -> str:
    """로그용 `0.2.0 (44813c2)`. commit을 모르면 `0.2.0 (?)`."""
    data = info_ or loaded()
    return f"{data.get('version') or '?'} ({data.get('commit') or '?'})"
