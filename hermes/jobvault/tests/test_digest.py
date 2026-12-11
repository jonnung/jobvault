"""digest 시험: 지문, 변화 감지, 한 줄 현황, 주입 문맥 상한."""

from __future__ import annotations

import copy
import json
import re
from datetime import date

from jobvault import digest


def test_fingerprint_is_json_and_tracks_key_fields(state: dict) -> None:
    fp = digest.fingerprint(state)

    json.dumps(fp)
    assert fp["jobs"]["J-0001"] == {"triage": "new", "score": 82, "open": True}
    assert fp["jobs"]["J-0004"]["score"] is None
    assert fp["applications"]["A-0001"] == {
        "stage": "applied",
        "updatedAt": "2026-12-09T19:53:39+09:00",
    }
    assert fp["runs"]["RUN-20261210-090000"] == "done"


def test_no_changes_is_empty(state: dict) -> None:
    fp = digest.fingerprint(state)

    assert digest.changes(fp, fp, state) == []


def test_empty_previous_fingerprint_reports_nothing(state: dict) -> None:
    cur_fp = digest.fingerprint(state)

    assert digest.changes({}, cur_fp, state) == []
    assert digest.changes(None, cur_fp, state) == []


def test_new_jobs_line_mentions_count_and_best(state: dict) -> None:
    previous = copy.deepcopy(state)
    del previous["jobs"]["J-0002"]
    prev_fp = digest.fingerprint(previous)
    cur_fp = digest.fingerprint(state)

    lines = digest.changes(prev_fp, cur_fp, state)

    assert "새 공고 1건(최고 70점 베버웍스 백엔드 개발자)" in lines


def test_new_jobs_ignores_merged_job(state: dict) -> None:
    previous = copy.deepcopy(state)
    del previous["jobs"]["J-0007"]
    prev_fp = digest.fingerprint(previous)
    cur_fp = digest.fingerprint(state)

    assert digest.changes(prev_fp, cur_fp, state) == []


def test_application_stage_change(state: dict) -> None:
    prev_fp = digest.fingerprint(state)
    state["applications"]["A-0001"]["stage"] = "interview"
    state["applications"]["A-0001"]["updatedAt"] = "2026-12-10T09:30:00+09:00"

    lines = digest.changes(prev_fp, digest.fingerprint(state), state)

    assert "지원 액션파워 시니어 백엔드 개발자: 지원함 → 면접" in lines


def test_application_stage_change_uses_korean_labels(state: dict) -> None:
    prev_fp = digest.fingerprint(state)
    state["applications"]["A-0003"]["stage"] = "preparing"

    lines = digest.changes(prev_fp, digest.fingerprint(state), state)

    assert "지원 베버웍스 백엔드 개발자: 끝남 → 준비 중" in lines


def test_new_application_line(state: dict) -> None:
    previous = copy.deepcopy(state)
    del previous["applications"]["A-0003"]
    prev_fp = digest.fingerprint(previous)

    lines = digest.changes(prev_fp, digest.fingerprint(state), state)

    assert "새 지원: 베버웍스 백엔드 개발자(끝남)" in lines


def test_run_finished(state: dict) -> None:
    prev_fp = digest.fingerprint(state)
    run = state["runs"]["RUN-20261210-100000"]
    run["status"] = "done"
    run["finishedAt"] = "2026-12-10T10:09:00+09:00"

    lines = digest.changes(prev_fp, digest.fingerprint(state), state)

    assert "실행 update-jobs 끝남(성공)" in lines


def test_run_finished_with_added_jobs(state: dict) -> None:
    prev_fp = digest.fingerprint(state)
    run = state["runs"]["RUN-20261210-100000"]
    run["status"] = "done"
    run["steps"] = [
        {"phase": "collect", "skill": "source-wanted", "status": "done", "added": 4, "updated": 1, "note": ""}
    ]

    lines = digest.changes(prev_fp, digest.fingerprint(state), state)

    assert "실행 update-jobs 끝남(성공, 새 공고 4)" in lines


def test_run_failed_label(state: dict) -> None:
    prev_fp = digest.fingerprint(state)
    run = state["runs"]["RUN-20261210-100000"]
    run["status"] = "failed"

    lines = digest.changes(prev_fp, digest.fingerprint(state), state)

    assert "실행 update-jobs 끝남(실패)" in lines


def test_run_started_between_turns(state: dict) -> None:
    previous = copy.deepcopy(state)
    del previous["runs"]["RUN-20261210-100000"]
    prev_fp = digest.fingerprint(previous)

    lines = digest.changes(prev_fp, digest.fingerprint(state), state)

    assert "실행 update-jobs 시작" in lines
    assert not any("끝남" in line for line in lines)


def test_run_started_and_finished_between_turns(state: dict) -> None:
    previous = copy.deepcopy(state)
    del previous["runs"]["RUN-20261210-090000"]
    prev_fp = digest.fingerprint(previous)

    lines = digest.changes(prev_fp, digest.fingerprint(state), state)

    assert "실행 find-jobs 끝남(성공, 새 공고 7)" in lines


def test_job_closed(state: dict) -> None:
    prev_fp = digest.fingerprint(state)
    state["jobs"]["J-0001"]["sources"][0]["open"] = False

    lines = digest.changes(prev_fp, digest.fingerprint(state), state)

    assert "공고 마감: 데이터라이즈 DevOps Engineer" in lines


def test_status_line(state: dict) -> None:
    line = digest.status_line(state, today=date(2026, 12, 10))

    assert line == "[jobvault] 공고 6(새 3) · 지원 3(면접 1) · 실행 중 1 · 7일 안 마감 1"


def test_status_line_deadline_window_moves_with_today(state: dict) -> None:
    # 12월 1일 기준이면 7일 안 마감이 J-0003(12/15)뿐 아니라 J-0005(12/13, 제외)도 아니다
    line = digest.status_line(state, today=date(2026, 12, 1))

    assert line.endswith("7일 안 마감 0")


def test_render_context_empty() -> None:
    assert digest.render_context([]) == ""
    assert digest.render_context(["", "  "]) == ""


def test_render_context_under_limit() -> None:
    text = digest.render_context(["새 공고 3건", "지원 A사: applied → interview"])

    assert text == "[jobvault 변화]\n- 새 공고 3건\n- 지원 A사: applied → interview"


def test_render_context_cuts_tail_and_keeps_limit() -> None:
    lines = [f"{i}번째 줄 " + "가" * 40 for i in range(60)]

    text = digest.render_context(lines, limit=1500)

    assert len(text) <= 1500
    assert text.startswith("[jobvault 변화]\n- 0번째 줄")
    assert text.endswith("(jobvault_overview로 확인)")
    match = re.search(r"… 외 (\d+)건 \(jobvault_overview로 확인\)$", text)
    assert match is not None
    kept = text.count("\n- ")
    assert kept + int(match.group(1)) == len(lines)


def test_render_context_tiny_limit() -> None:
    text = digest.render_context(["아주 긴 줄 " * 100], limit=20)

    assert len(text) <= 20
