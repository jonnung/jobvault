"""pytest 공용 설정. Hermes 없이 client·digest·tools만 시험한다."""

from __future__ import annotations

import socket
import sys
import types
from pathlib import Path

import pytest

TESTS_DIR = Path(__file__).resolve().parent
PACKAGE_DIR = TESTS_DIR.parent

# 가짜 서버를 import할 수 있게 tests 폴더를 경로에 넣는다
if str(TESTS_DIR) not in sys.path:
    sys.path.insert(0, str(TESTS_DIR))

# 플러그인의 __init__.py(Hermes 배선)는 싣지 않고 하위 모듈만 시험한다.
# __init__.py가 Hermes를 import하게 되더라도 이 테스트는 영향을 받지 않게, 빈 패키지로 등록한다.
if "jobvault" not in sys.modules:
    package = types.ModuleType("jobvault")
    package.__path__ = [str(PACKAGE_DIR)]
    sys.modules["jobvault"] = package

from fake_jobvault import FakeJobvault, sample_state  # noqa: E402
from jobvault.client import JobvaultClient  # noqa: E402


@pytest.fixture
def state() -> dict:
    return sample_state()


@pytest.fixture
def fake():
    server = FakeJobvault().start()
    try:
        yield server
    finally:
        server.stop()


@pytest.fixture
def client(fake: FakeJobvault) -> JobvaultClient:
    return JobvaultClient(fake.url, timeout=5)


@pytest.fixture
def dead_url() -> str:
    """아무것도 듣지 않는 포트. 연결이 거절되는 주소를 만든다."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return f"http://127.0.0.1:{port}"
