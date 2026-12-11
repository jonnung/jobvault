"""version.py 시험: plugin.yaml 파싱, git 실패, stale 판정."""

from __future__ import annotations

import subprocess
from pathlib import Path

import pytest

from jobvault import version


def test_parse_version_reads_only_top_level_line():
    text = 'name: jobvault\nversion: 0.2.0  # 올림\nnested:\n  version: 9.9.9\n'
    assert version.parse_version(text) == "0.2.0"
    assert version.parse_version('version: "1.2.3"\n') == "1.2.3"
    assert version.parse_version("name: x\n  version: 3\n") is None


def test_real_plugin_yaml_has_a_version():
    assert version.read_version() == version.parse_version((version.PACKAGE_DIR / "plugin.yaml").read_text())
    assert version.read_version()


def test_read_version_missing_file_is_none(tmp_path):
    assert version.read_version(tmp_path) is None


def test_read_commit_none_when_git_missing_or_fails(tmp_path, monkeypatch):
    # git 저장소가 아닌 폴더: git이 0이 아닌 코드로 끝난다
    monkeypatch.setenv("GIT_CEILING_DIRECTORIES", str(tmp_path.parent))
    assert version.read_commit(tmp_path) is None

    def no_git(*a, **kw):
        raise FileNotFoundError("git")

    monkeypatch.setattr(version.subprocess, "run", no_git)
    assert version.read_commit(tmp_path) is None

    def slow(*a, **kw):
        raise subprocess.TimeoutExpired("git", 2)

    monkeypatch.setattr(version.subprocess, "run", slow)
    assert version.read_commit(tmp_path) is None


def test_commit_ignores_commits_outside_the_package(tmp_path):
    import os

    env = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"}

    def git(*a):
        return subprocess.run(["git", "-C", str(tmp_path), *a], check=True, capture_output=True, text=True, env=env)

    pkg = tmp_path / "hermes" / "jobvault"
    pkg.mkdir(parents=True)
    git("init", "-q")
    (pkg / "plugin.yaml").write_text("version: 0.2.0\n")
    git("add", ".")
    git("commit", "-q", "-m", "plugin")
    before = version.read_commit(pkg)
    (tmp_path / "src.ts").write_text("x")
    git("add", ".")
    git("commit", "-q", "-m", "core only")
    assert git("rev-parse", "--short", "HEAD").stdout.strip() != before
    assert version.read_commit(pkg) == before
    (pkg / "plugin.yaml").write_text("version: 0.2.1\n")
    git("commit", "-q", "-am", "plugin again")
    assert version.read_commit(pkg) != before


def test_read_commit_none_when_nothing_committed_in_package(tmp_path):
    import os

    subprocess.run(["git", "-C", str(tmp_path), "init", "-q"], check=True, env=os.environ)
    assert version.read_commit(tmp_path) is None


def test_read_commit_returns_short_hash_in_a_repo(tmp_path):
    env = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"}
    run = lambda *a: subprocess.run(["git", "-C", str(tmp_path), *a], check=True, capture_output=True, env={**__import__("os").environ, **env})  # noqa: E731
    run("init", "-q")
    (tmp_path / "f").write_text("x")
    run("add", ".")
    run("commit", "-q", "-m", "x")
    commit = version.read_commit(tmp_path)
    assert commit and 4 <= len(commit) <= 12


@pytest.mark.parametrize(
    "loaded,disk,stale",
    [
        ({"version": "0.2.0", "commit": "abc"}, {"version": "0.2.0", "commit": "abc"}, False),
        ({"version": "0.2.0", "commit": "abc"}, {"version": "0.3.0", "commit": "abc"}, True),
        ({"version": "0.2.0", "commit": "abc"}, {"version": "0.2.0", "commit": "def"}, True),
        ({"version": "0.2.0", "commit": None}, {"version": "0.2.0", "commit": "def"}, False),  # null 칸은 비교 안 함
        ({"version": "0.2.0", "commit": "abc"}, {"version": None, "commit": "abc"}, False),
        ({"version": None, "commit": None}, {"version": None, "commit": None}, False),
    ],
)
def test_is_stale(loaded, disk, stale):
    assert version.is_stale(loaded, disk) is stale


def test_loaded_is_frozen_while_disk_is_reread(tmp_path, monkeypatch):
    first = version.loaded()
    pkg = tmp_path
    (pkg / "plugin.yaml").write_text("version: 9.9.9\n")
    assert version.disk(pkg)["version"] == "9.9.9"
    assert version.loaded() == first and first["loadedAt"]
    (pkg / "plugin.yaml").write_text("version: 9.9.10\n")
    assert version.disk(pkg)["version"] == "9.9.10"


def test_info_marks_stale_when_disk_moves(monkeypatch):
    loaded = version.loaded()
    monkeypatch.setattr(version, "disk", lambda package_dir=None: {"version": "99.0.0", "commit": loaded["commit"]})
    info = version.info()
    assert info["stale"] is True and info["version"] == loaded["version"] and info["disk"]["version"] == "99.0.0"


def test_label():
    assert version.label({"version": "0.2.0", "commit": "abc"}) == "0.2.0 (abc)"
    assert version.label({"version": "0.2.0", "commit": None}) == "0.2.0 (?)"
