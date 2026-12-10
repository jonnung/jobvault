"""jobvault HTTP 클라이언트.

이미 실행 중인 jobvault 서버(기본 http://127.0.0.1:4777)에 붙는 얇은 클라이언트다.
표준 라이브러리(urllib)만 쓴다. 모든 요청에 `x-jobvault: 1`을 붙이고,
서버가 꺼져 있으면 JobvaultUnavailable, 4xx/5xx면 JobvaultError를 던진다.
"""

from __future__ import annotations

import json
import os
import socket
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

DEFAULT_BASE_URL = "http://127.0.0.1:4777"
UNAVAILABLE_MESSAGE = "jobvault 서버가 꺼져 있습니다. 터미널에서 `jobvault`로 켜세요"


class JobvaultUnavailable(Exception):
    """서버가 꺼져 있거나 응답하지 않는다."""


class JobvaultError(Exception):
    """서버가 4xx/5xx로 답했다. status와 서버가 준 몸체를 담는다."""

    def __init__(self, status: int, body: dict | str | None = None):
        self.status = int(status)
        self.body = body if body is not None else ""
        super().__init__(self._message())

    def _message(self) -> str:
        if isinstance(self.body, dict):
            msg = self.body.get("message") or self.body.get("error")
            if msg:
                return f"jobvault가 요청을 거절했습니다({self.status}): {msg}"
            code = self.body.get("code")
            if code:
                return f"jobvault가 요청을 거절했습니다({self.status}): {code}"
        text = str(self.body).strip()
        if text:
            return f"jobvault가 요청을 거절했습니다({self.status}): {text[:300]}"
        return f"jobvault가 요청을 거절했습니다({self.status})"


def _parse_body(raw: bytes) -> Any:
    """응답 몸체를 JSON으로 읽는다. JSON이 아니면 글자 그대로 돌려준다."""
    if not raw:
        return None
    text = raw.decode("utf-8", "replace")
    try:
        return json.loads(text)
    except (ValueError, TypeError):
        return text


def _error_body(raw: bytes) -> dict | str:
    parsed = _parse_body(raw)
    if parsed is None:
        return ""
    if isinstance(parsed, (dict, str)):
        return parsed
    return str(parsed)


class JobvaultClient:
    def __init__(self, base_url: str | None = None, timeout: float = 10):
        url = base_url if base_url is not None else os.environ.get("JOBVAULT_URL", DEFAULT_BASE_URL)
        self.base_url = (url or DEFAULT_BASE_URL).rstrip("/")
        self.timeout = timeout

    # ------------------------------------------------------------ 공용

    def _url(self, path: str, params: dict | None = None) -> str:
        if not path.startswith("/"):
            path = "/" + path
        url = self.base_url + path
        if params:
            clean = {k: v for k, v in params.items() if v is not None}
            if clean:
                url += ("&" if "?" in url else "?") + urllib.parse.urlencode(clean, doseq=True)
        return url

    def _headers(self, has_body: bool) -> dict[str, str]:
        headers = {"x-jobvault": "1", "accept": "application/json"}
        if has_body:
            headers["content-type"] = "application/json"
        return headers

    def _open(
        self,
        method: str,
        path: str,
        *,
        params: dict | None = None,
        body: Any = None,
        timeout: float | None = None,
        has_body: bool = False,
    ) -> tuple[bytes, str]:
        data = None
        if has_body:
            data = json.dumps(body if body is not None else {}, ensure_ascii=False).encode("utf-8")
        request = urllib.request.Request(
            self._url(path, params),
            data=data,
            method=method,
            headers=self._headers(has_body),
        )
        try:
            with urllib.request.urlopen(request, timeout=timeout if timeout is not None else self.timeout) as response:
                raw = response.read()
                content_type = response.headers.get("content-type", "") or ""
                return raw, content_type
        except urllib.error.HTTPError as err:
            raise JobvaultError(err.code, _error_body(err.read())) from None
        except (urllib.error.URLError, TimeoutError, socket.timeout, ConnectionError, OSError):
            raise JobvaultUnavailable(UNAVAILABLE_MESSAGE) from None

    # ------------------------------------------------------------ 메서드

    def get(self, path: str, params: dict | None = None, timeout: float | None = None) -> Any:
        raw, _ = self._open("GET", path, params=params, timeout=timeout)
        parsed = _parse_body(raw)
        if isinstance(parsed, str):
            raise JobvaultError(200, parsed)
        return parsed

    def post(self, path: str, body: Any = None, timeout: float | None = None) -> Any:
        raw, _ = self._open("POST", path, body=body, timeout=timeout, has_body=True)
        parsed = _parse_body(raw)
        if isinstance(parsed, str):
            raise JobvaultError(200, parsed)
        return parsed

    def patch(self, path: str, body: Any = None, timeout: float | None = None) -> Any:
        raw, _ = self._open("PATCH", path, body=body, timeout=timeout, has_body=True)
        parsed = _parse_body(raw)
        if isinstance(parsed, str):
            raise JobvaultError(200, parsed)
        return parsed

    def get_bytes(self, path: str, timeout: float | None = None) -> tuple[bytes, str]:
        """이미지 같은 이진 응답. (본문, content-type)을 돌려준다."""
        return self._open("GET", path, timeout=timeout)
