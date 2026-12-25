"""バックアップ（エクスポートした JSON）の全員で一括通報が最後まで進むかを、実際の X に何も送らずに確かめる。

1. X 公式の oEmbed API（ログイン不要）で、各ポストのいまの状態（表示できる・ID を変更した・表示できない）を調べる
2. 同じ状態を模擬 X（tools/mock_x.py）に作り、ポップアップの「インポート」「通報開始」から動かす
   - 全員分を読み込み、最初の数人を実際と同じ速さで処理する
   - 全員を分担し、待ち時間を縮めて最後まで処理する
   - 最初の数十人を、途中で何度もアクセスを制限されることにして、最後まで処理する

    .venv/bin/python tools/replay_backup.py zombie-hunter-backup.json
    .venv/bin/python tools/replay_backup.py zombie-hunter-backup.json --refresh   # 状態を調べ直す
"""
import argparse
import http.client
import json
import os
import random
import sys
import tempfile
import threading
import time
from collections import Counter
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
from dataclasses import asdict, dataclass
from pathlib import Path
from urllib.parse import urlencode

from common import DIST_DIR, OUT_DIR, build_extension, shorten_countdown, speed_up
from e2e import notification, open_env, pause, reported_handles, shown_notifications, wait_until
from mock_x import BLOCKED_REPLY, MockUser, MockX, Mode

MODES: tuple[Mode, ...] = ("new", "old")
OEMBED_HOST = "publish.x.com"
OEMBED_WORKERS = 4
SHARDS_PER_MODE = 8
# ほとんどは待ち時間なので、CPU の数より少し多く動かす
BROWSERS = min(len(MODES) * (SHARDS_PER_MODE + 2), max(1, (os.cpu_count() or 2) * 3 // 2))
REALTIME_COUNT = 12
LIMITED_COUNT = 40

# 実際の画面の文言は理由ごとに違い、API からは分からないので、ありうるものを順に割り当てる。
# None は「このポストは存在しません」だけのページ
NOT_FOUND_NOTICES = (None, "このポストは、ポストの作成者により削除されました。", BLOCKED_REPLY)
FORBIDDEN_NOTICES = (
    "凍結されたアカウントによるポストです。",
    "非公開アカウントによるポストです。",
    "このポストは、凍結されたアカウントによるものです。",
    "このアカウントの所有者はポストを表示できるアカウントを制限しているため、このポストを表示できません。",
)


@dataclass(frozen=True)
class PostState:
    status: int
    """200: 表示できる、403: 凍結・非公開、404: 削除"""
    author: str | None


# ---------------- 1. いまの状態 ----------------

def fetch_states(urls: list[str]) -> dict[str, PostState]:
    local, stop = threading.local(), threading.Event()

    def request(url: str) -> tuple[int, bytes]:
        conn: http.client.HTTPSConnection | None = getattr(local, "conn", None)
        if conn is None:
            conn = local.conn = http.client.HTTPSConnection(OEMBED_HOST, timeout=20)
        query = urlencode({"url": url, "omit_script": 1, "hide_thread": 1, "hide_media": 1, "dnt": 1})
        conn.request("GET", f"/oembed?{query}", headers={"Accept": "application/json", "User-Agent": "oembed-check/1.0"})
        res = conn.getresponse()
        return res.status, res.read()

    def fetch(url: str) -> tuple[str, PostState]:
        error: object = None
        for attempt in range(3):
            if stop.is_set():
                break
            try:
                status, body = request(url)
            except (OSError, http.client.HTTPException) as e:
                local.conn, error = None, e
            else:
                if status == 429:
                    stop.set()
                    raise RuntimeError("X のアクセス制限（429）です。時間をおいてやり直してください")
                if status == 200:
                    return url, PostState(status, json.loads(body)["author_url"].rsplit("/", 1)[-1])
                if status in (403, 404):
                    return url, PostState(status, None)
                error = f"HTTP {status}"
            time.sleep(1 + attempt)
        raise RuntimeError(f"{url} の状態を調べられませんでした: {error}")

    with ThreadPoolExecutor(OEMBED_WORKERS) as pool:
        return dict(pool.map(fetch, urls))


def load_states(urls: list[str], cache: Path, refresh: bool) -> dict[str, PostState]:
    cached = {} if refresh or not cache.exists() else \
        {url: PostState(**state) for url, state in json.loads(cache.read_text(encoding="utf-8")).items()}
    missing = [url for url in urls if url not in cached]
    if missing:
        print(f"{len(missing)}件の状態を調べています...", flush=True)
        cached |= fetch_states(missing)
        cache.write_text(json.dumps({url: asdict(s) for url, s in cached.items()}, indent=0), encoding="utf-8")
    return cached


# ---------------- 2. 模擬 X で流す ----------------

@dataclass(frozen=True)
class Case:
    entry: dict[str, str]
    user: MockUser

    @property
    def kind(self) -> str:
        if self.user.unavailable or self.user.tombstone not in (None, BLOCKED_REPLY):
            return "表示できない"
        if self.user.tombstone == BLOCKED_REPLY:
            return "理由の分からない「表示できません」"
        return "ID を変更した" if self.user.old_handle else "表示できる"


def make_cases(entries: list[dict[str, str]], states: dict[str, PostState]) -> list[Case]:
    counts: Counter[int] = Counter()

    def make(entry: dict[str, str]) -> Case:
        state, handle = states[entry["url"]], entry["id"].removeprefix("@")
        current = state.author or handle
        renamed = current.lower() != handle.lower()
        user = MockUser(current, entry["name"], entry["url"].rsplit("/", 1)[-1], text=entry["text"], blocked=True,
                        old_handle=handle if renamed else None)
        if state.status != 200:
            notices = NOT_FOUND_NOTICES if state.status == 404 else FORBIDDEN_NOTICES
            user.tombstone = notices[counts[state.status] % len(notices)]
            user.unavailable = user.tombstone is None
            counts[state.status] += 1
        return Case(entry, user)

    return [make(entry) for entry in entries]


def limit_sometimes(mock: MockX) -> None:
    """ときどき、どこかの操作が何回か続けて断られることにする"""
    count = random.randint(1, 4)
    match random.randrange(12):
        case 0:
            mock.rate_limits = count
        case 1:
            mock.open_limits = count
        case 2:
            mock.block_limits = count
        case 3:
            mock.next_loads = ["error"] * count
        case 4:
            mock.next_loads = ["blank"]
        case _:
            pass


def replay(mode: Mode, cases: list[Case], dist: Path, stop_after: int | None = None, is_limited: bool = False) -> list[str]:
    """読み込みから一括通報まで動かし、期待と違うところを返す。stop_after 人を処理したら「通報停止」を押す"""
    label = f"{mode} {cases[0].entry['id']}〜{'（制限あり）' if is_limited else ''}"
    with open_env(mode, dist) as env:
        env.mock.thread_size = 4
        # ID を変えた後の名前が別の人の以前の名前と重なることがあるので、ポスト番号で登録する
        env.mock.users = {c.user.status_id: c.user for c in cases}
        env.import_backup([c.entry for c in cases])
        imported = env.zombie_ids()
        if imported != [c.entry["id"] for c in cases]:
            return [f"{label}: インポートされた人数や順番が違う（{len(imported)}人）"]

        page = env.start_all_purge()
        if stop_after is not None:
            wait_until(lambda: len(env.zombie_ids()) <= len(cases) - stop_after, 120, "最初の数人が処理される")
            env.storage_page().locator("#all-purge-stop-button").click()
            wait_until(lambda: "停止" in notification(page), 40, "停止の表示")
        else:
            # 待ち時間を縮めた拡張機能に合わせて、模擬 X の待ち時間も縮める
            env.mock.menu_load_ms //= 10
            env.mock.button_delay_ms //= 10
            # ポップアップを開いたままだと、1人進むごとに一覧を描き直して遅くなる
            env.storage_page().goto(env.popup_url.replace("popup.html", "popup.css"))

            def is_finished() -> bool:
                if is_limited:
                    limit_sometimes(env.mock)
                return env.all_purge_stopped()

            wait_until(is_finished, 400, "最後まで進む")
        pause(0.5)

        rest = env.zombie_ids()
        kept = [c.entry["id"] for c in cases if c.user.tombstone == BLOCKED_REPLY]
        done = cases if stop_after is None else \
            cases[:next(i for i, c in enumerate(cases) if c.entry["id"] == rest[0])]
        expected_reports = [c.user.handle for c in done if not c.user.unavailable and c.user.tombstone is None]
        expected_rest = [c.entry["id"] for c in cases if c not in done] + [i for i in kept if i in {c.entry["id"] for c in done}]
        reports = reported_handles(env)
        problems: list[str] = []
        if is_limited:
            # 断られた人は後に回るので、順番は変わる
            reports, expected_reports, rest, expected_rest = map(sorted, (reports, expected_reports, rest, expected_rest))
            waits = sum("リトライします" in text for text in shown_notifications(page))
            if waits < 10:
                problems.append(f"{label}: 制限が再現されていない（待ったのは{waits}回）")
        if reports != expected_reports:
            problems.append(f"{label}: 通報 {len(reports)}件（期待 {len(expected_reports)}件）"
                            f" 差分 {sorted(set(reports) ^ set(expected_reports))[:5]}")
        if rest != expected_rest:
            problems.append(f"{label}: 残り {len(rest)}人（期待 {len(expected_rest)}人）差分 {sorted(set(rest) ^ set(expected_rest))[:5]}")
        if env.storage_get("totalPurgeCountsKey").get("totalPurgeCountsKey") != len(expected_reports):
            problems.append(f"{label}: 累計通報数が違う")
        if problems:
            problems.append(f"{label}: 最後の表示「{notification(page)}」")
        return problems


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("backup", type=Path)
    parser.add_argument("--refresh", action="store_true", help="保存してある状態を使わず、調べ直す")
    args = parser.parse_args()

    entries: list[dict[str, str]] = json.loads(args.backup.read_text(encoding="utf-8"))
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    states = load_states([e["url"] for e in entries], OUT_DIR / "backup-states.json", args.refresh)
    cases = make_cases(entries, states)
    print(f"{len(cases)}人:", ", ".join(f"{kind} {n}人" for kind, n in Counter(c.kind for c in cases).most_common()), flush=True)

    build_extension()
    started = time.time()
    with tempfile.TemporaryDirectory(prefix="zh-replay-") as tmp, ProcessPoolExecutor(BROWSERS) as pool:
        fast = speed_up(DIST_DIR, Path(tmp) / "fast")
        without_waits = shorten_countdown(fast, Path(tmp) / "without-waits")
        size = -(-len(cases) // SHARDS_PER_MODE)
        shards = [cases[i:i + size] for i in range(0, len(cases), size)]
        jobs = [pool.submit(replay, mode, cases, DIST_DIR, REALTIME_COUNT) for mode in MODES] + \
               [pool.submit(replay, mode, cases[:LIMITED_COUNT], without_waits, is_limited=True) for mode in MODES] + \
               [pool.submit(replay, mode, shard, fast) for shard in shards for mode in MODES]
        problems = [problem for job in jobs for problem in job.result()]

    reports = sum(c.kind in ("表示できる", "ID を変更した") for c in cases)
    print(f"新UI・旧UIの模擬 X でそれぞれ{len(cases)}人を処理（{time.time() - started:.0f}秒、通報の対象は{reports}人）")
    print("\n".join(["NG:", *problems]) if problems else "OK")
    sys.exit(1 if problems else 0)


if __name__ == "__main__":
    main()
