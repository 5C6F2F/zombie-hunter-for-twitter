"""拡張機能（dist/）を Chromium に読み込み、模擬 X（tools/mock_x.py）で動作を確かめる。

x.com へのリクエストはすべて模擬ページに差し替え、それ以外は遮断するので、実際の X には何も送らない。
--real を付けると、模擬ページの代わりに、X が公開している新UIのプログラム（tools/x_web.py）を作り物のデータで動かす。
その場合も X から公開ファイルを取得するだけで、操作は送らない。

    .venv/bin/python tools/e2e.py            # ビルドして全テスト（並列）
    .venv/bin/python tools/e2e.py purge      # 名前に purge を含むテストだけ
    .venv/bin/python tools/e2e.py -j 1       # 1つずつ実行
    .venv/bin/python tools/e2e.py --real     # 本物の新UIで実行

失敗したテストの画面と記録は tools/out/ に残る。
"""
import argparse
import json
import os
import re
import sys
import tempfile
import time
import traceback
from collections.abc import Callable, Generator
from concurrent.futures import ProcessPoolExecutor, as_completed
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Literal
from urllib.parse import urlparse

from common import (
    DIST_DIR, OUT_DIR, build_extension, prepend_script, shorten_countdown, speed_up, unpacked_extension_id,
)
from mock_x import BLANK_PAGE, BLOCKED_REPLY, LOCKED_PATH, Account, MockUser, MockX, Mode, PageLoad
from playwright.sync_api import BrowserContext, FilePayload, Page, Route, sync_playwright
from playwright.sync_api import Error as PlaywrightError
from x_api import LOGIN_COOKIES, ApiRequest, is_post_query, respond
from x_web import FILES_URL, XWeb, open_x_web, read_file, read_page

SEPARATOR = "sepalator" * 10
NO_NAME = "noName" * 10
# ブロックの確認画面。旧UIは alertdialog、新UIは dialog
CONFIRM_DIALOG = "[role=alertdialog], [role=dialog]"

# テストを動かす画面。new と old は模擬ページ、real は X が公開している新UIのプログラム
Screen = Literal["new", "old", "real"]


@dataclass
class Env:
    ctx: BrowserContext
    mock: MockX
    extension_id: str
    logs: list[str]

    @property
    def popup_url(self) -> str:
        return f"chrome-extension://{self.extension_id}/popup/popup.html"

    def storage_page(self) -> Page:
        prefix = f"chrome-extension://{self.extension_id}/"
        page = next((p for p in self.ctx.pages if p.url.startswith(prefix)), None)
        if page is None:
            page = self.ctx.new_page()
            page.goto(self.popup_url)
        return page

    def storage_get(self, key: str | None = None) -> dict[str, object]:
        return self.storage_page().evaluate("(key) => chrome.storage.local.get(key)", key)

    def storage_set(self, values: dict[str, object]) -> None:
        self.storage_page().evaluate("(v) => chrome.storage.local.set(v)", values)

    def set_zombies(self, users: list[MockUser]) -> None:
        value = "".join(
            f"@{u.registered_handle}{SEPARATOR}{u.name or NO_NAME}{SEPARATOR}{u.text}{SEPARATOR}"
            f"{registered_url(u)}{SEPARATOR}"
            for u in users
        )
        self.storage_set({"zombiesKey": value})

    def import_backup(self, entries: list[dict[str, str]]) -> None:
        """ポップアップの「インポート」から読み込む"""
        popup = self.storage_page()
        payload: FilePayload = {"name": "zombie-hunter-backup.json", "mimeType": "application/json",
                                "buffer": json.dumps(entries, ensure_ascii=False).encode()}
        popup.locator("#others-open-button").click()
        popup.locator("#import-button").set_input_files(payload)
        popup.locator("#import-completed").wait_for(state="visible")

    def start_all_purge(self) -> Page:
        """ポップアップの「通報開始」を押し、作業用のタブを返す"""
        # リストを storage に直接書き込んだときは、ポップアップの一覧に出ていない
        self.storage_page().reload()
        with self.ctx.expect_page() as new_page:
            self.storage_page().locator("#all-purge-button").click()
        return new_page.value

    def all_purge_stopped(self) -> bool:
        return self.storage_get("allPurgeRunningKey").get("allPurgeRunningKey") is False

    def watch_often(self) -> None:
        """一括通報のタブの見張りは1分ごとなので、間隔を縮める"""
        self.storage_page().evaluate("() => chrome.alarms.create('all-purge-watch', { periodInMinutes: 0.02 })")

    def set_account(self, account: Account) -> None:
        """ログアウトや、アカウントのロックを再現する。X の画面は、次に通信したときに変わる"""
        self.mock.account = account
        if account == "loggedOut":
            self.ctx.clear_cookies(name="twid")
        else:
            self.log_in()

    def log_in(self) -> None:
        self.ctx.add_cookies([{"name": name, "value": value, "domain": ".x.com", "path": "/"}
                              for name, value in LOGIN_COOKIES.items()])

    def zombie_ids(self) -> list[str]:
        value = str(self.storage_get().get("zombiesKey") or "")
        return value.split(SEPARATOR)[0:-1:4]

    def new_page(self) -> Page:
        page = self.ctx.new_page()
        page.on("console", lambda m: self.logs.append(f"[{m.type}] {m.text}"))
        page.on("pageerror", lambda e: self.logs.append(f"[pageerror] {e}"))
        return page


# 同期 API では、route のハンドラー（模擬 X への通報・ブロックの記録）は Playwright の呼び出し中にしか動かない。
# time.sleep で待つと記録が反映されないので、必ず Playwright の待機を使う。
_pump: list[Page] = []


def pause(seconds: float) -> None:
    if not _pump:
        raise RuntimeError("pause() は open_env() の中で使う")
    _pump[0].wait_for_timeout(seconds * 1000)


def wait_until(cond: Callable[[], bool], timeout: float, message: str) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if cond():
            return
        pause(0.25)
    raise AssertionError(f"timeout: {message}")


def answer_as_mock(route: Route, mock: MockX) -> None:
    """模擬ページを返す"""
    if urlparse(route.request.url).hostname in ("x.com", "twitter.com"):
        body = mock.render(route.request.url)
        answer_document(route, mock, body)
    else:
        route.abort()


def answer_document(route: Route, mock: MockX, body: str) -> None:
    """直前に数えた読み込みの結果に合わせて、ページそのものを返す"""
    if mock.page_load == "refused":
        # 中身が空なので、ブラウザのエラー画面になる
        route.fulfill(status=429, body="")
    else:
        route.fulfill(status=200, content_type="text/html; charset=utf-8", body=body)


def answer_as_real(route: Route, mock: MockX, web: XWeb) -> None:
    """本物の新UIのプログラムと、作り物のサーバーの応答を返す"""
    request, url = route.request, urlparse(route.request.url)
    if request.url.startswith(FILES_URL):
        file = read_file(web, request.url.removeprefix(FILES_URL))
        if file:
            route.fulfill(status=200, content_type=file.content_type, body=file.body)
        else:
            route.fulfill(status=404)
    elif url.hostname not in ("x.com", "api.x.com"):
        route.abort()
    elif request.resource_type == "document":
        answer_document(route, mock, BLANK_PAGE if mock.start_page_load(request.url) == "blank" else read_page(web))
    elif mock.page_load == "stalled" and is_post_query(request.url):
        # 答えないままにする。ページを移れば取り消される
        pass
    else:
        body = (request.post_data_buffer or b"").decode("utf-8", errors="replace")
        response = respond(mock, ApiRequest(request.url, body, request.frame.url))
        route.fulfill(status=response.status, json=response.body)


def allow_extension_reload(profile: Path) -> None:
    """デベロッパーモードを入れておく。そうしないと、拡張機能の更新を再現したときに、読み込み直されずに無効になる"""
    preferences = profile / "Default" / "Preferences"
    preferences.parent.mkdir()
    preferences.write_text(json.dumps({"extensions": {"ui": {"developer_mode": True}}}), encoding="utf-8")


@contextmanager
def open_env(mode: Mode, dist: Path = DIST_DIR, web: XWeb | None = None, show: bool = False) -> Generator[Env]:
    """web を渡すと、模擬ページの代わりに本物の新UIを動かす。show なら、手で触れるように窓を開く"""
    mock = MockX(mode)
    logs: list[str] = []
    with sync_playwright() as p, tempfile.TemporaryDirectory(prefix="zh-e2e-") as profile:
        allow_extension_reload(Path(profile))
        ctx = p.chromium.launch_persistent_context(
            profile,
            channel="chromium",
            headless=not show,
            locale="ja-JP",
            # ページの Service Worker を経由する通信は差し替えられない
            service_workers="block",
            no_viewport=show,
            viewport=None if show else {"width": 1280, "height": 900},
            args=[
                f"--disable-extensions-except={dist}",
                f"--load-extension={dist}",
                # 差し替えを経由しない通信があっても実際の X に届かないよう、名前解決をすべて失敗させる
                "--host-resolver-rules=MAP * ~NOTFOUND",
            ],
        )

        def handle(route: Route) -> None:
            request = route.request
            if request.url.startswith("chrome-extension://"):
                route.continue_()
            elif request.url == "https://x.com/__mock/event":
                mock.record(json.loads(request.post_data or "{}"))
                route.fulfill(status=204)
            elif web:
                answer_as_real(route, mock, web)
            else:
                answer_as_mock(route, mock)

        ctx.route("**/*", handle)
        if web:
            ctx.add_init_script(web.init_script)
        env = Env(ctx, mock, unpacked_extension_id(dist), logs)
        env.log_in()
        ctx.add_init_script(RECORD_NOTIFICATIONS)
        env.storage_page().evaluate("() => chrome.storage.local.clear()")
        _pump[:] = [env.storage_page()]
        try:
            yield env
        finally:
            _pump.clear()
            ctx.close()


def users(*handles: str, blocked: bool = False) -> list[MockUser]:
    return [MockUser(h, f"ゾンビ{h}", str(1000 + i), blocked=blocked) for i, h in enumerate(handles)]


def registered_url(u: MockUser) -> str:
    return f"https://x.com/{u.registered_handle}/status/{u.status_id}"


def backup_entry(u: MockUser) -> dict[str, str]:
    return {"id": f"@{u.registered_handle}", "name": u.name, "text": u.text, "url": registered_url(u)}


def shown_authors(page: Page) -> list[str]:
    """見えているポストの投稿者。隠し方や、X がポストを消すかどうかにはよらない"""
    return page.evaluate("""() => [...document.querySelectorAll('article')].filter((a) => a.checkVisibility())
      .map((a) => a.querySelector('a[href^="/"]')?.getAttribute('href').slice(1)).filter(Boolean)""")


def button_center(page: Page, index: int) -> tuple[float, float]:
    """見えている非表示ボタンのうち index 番目の中心"""
    box = page.locator("img.hide-button:visible").nth(index).bounding_box()
    assert box is not None, "非表示ボタンが見えていない"
    return box["x"] + box["width"] / 2, box["y"] + box["height"] / 2


def press_mouse(page: Page, hold_ms: int = 0) -> None:
    page.mouse.down()
    page.wait_for_timeout(hold_ms)
    page.mouse.up()


def press_repeatedly(page: Page, count: int, interval_ms: int = 120) -> None:
    """ポインターを動かさずに、いまの位置を続けて押す"""
    for _ in range(count):
        press_mouse(page)
        page.wait_for_timeout(interval_ms)


def press_down_the_row(page: Page, count: int, first: int = 0, interval_ms: int = 120, hold_ms: int = 0) -> None:
    """
    first 番目の非表示ボタンにポインターを合わせ、動かさずに続けて押す。
    次のポストが上がってくる前に押しても誰も消えないので、人と同じように、来たのを見てから押す
    """
    x, y = button_center(page, first)
    page.mouse.move(x, y)
    for _ in range(count):
        page.wait_for_function("""([x, y]) => [...document.querySelectorAll('img.hide-button')].some((button) => {
          const { left, top, width, height } = button.getBoundingClientRect();
          return width > 0 && Math.abs(left + width / 2 - x) < 24 && Math.abs(top + height / 2 - y) < 48;
        })""", arg=[x, y])
        press_mouse(page, hold_ms)
        page.wait_for_timeout(interval_ms)


def blocked_handles(env: Env) -> list[str]:
    """ブロックされた人を、ブロックされた順に返す"""
    return [str(e["user"]) for e in env.mock.events_of("block") if e["blocked"]]


def notification(page: Page) -> str:
    try:
        return page.evaluate("() => document.getElementById('zombie-hunter-notification')?.textContent ?? ''")
    except PlaywrightError as error:
        if "Execution context was destroyed" in str(error):
            # 次のページへ移っている途中
            return ""
        raise


# 表示した文言を、ページを移っても残るように記録する。秒読みは最初の1回だけ
RECORD_NOTIFICATIONS = r"""(() => {
  const key = "zh-test-notifications";
  const withoutSeconds = (text) => text.replace(/\d+秒後/, "");
  new MutationObserver(() => {
    const text = document.getElementById("zombie-hunter-notification")?.textContent;
    const texts = JSON.parse(sessionStorage.getItem(key) ?? "[]");
    if (text && withoutSeconds(texts.at(-1) ?? "") !== withoutSeconds(text)) {
      sessionStorage.setItem(key, JSON.stringify([...texts, text]));
    }
  }).observe(document, { childList: true, subtree: true });
})();"""


def shown_notifications(page: Page) -> list[str]:
    """RECORD_NOTIFICATIONS で記録した文言"""
    return page.evaluate("() => JSON.parse(sessionStorage.getItem('zh-test-notifications') ?? '[]')")


def retry_waits(page: Page) -> list[int]:
    """「○秒後にリトライします（n回目）」の秒数を、表示した順に返す。回数も1つずつ増えていることを確かめる"""
    found = [match for text in shown_notifications(page) if (match := re.search(r"(\d+)秒後にリトライします（(\d+)回目）", text))]
    assert [int(m[2]) for m in found] == list(range(1, len(found) + 1)), [m[0] for m in found]
    return [int(m[1]) for m in found]


def opened_handles(env: Env) -> list[str]:
    """ポストのページを開かれた人を、開かれた順に返す"""
    return [urlparse(url).path.split("/")[1] for url in env.mock.page_loads if "/status/" in url]


def reported_handles(env: Env) -> list[str]:
    """報告が受け付けられた人を、受け付けられた順に返す"""
    return [str(e["user"]) for e in env.mock.events_of("report")]


# ---------------- テスト ----------------

def test_no_reload_and_buttons(env: Env) -> None:
    """通常の閲覧中は再読み込みしない（1.6 は約20秒で再読み込みしていた）。非表示ボタンが付く"""
    for u in users("alice", "bob", "carol"):
        env.mock.add(u)
    page = env.new_page()
    page.goto("https://x.com/home")
    wait_until(lambda: page.locator("img.hide-button").count() == 3, 5, "非表示ボタンが3つ付く")
    pause(25)
    assert len(env.mock.page_loads) == 1, f"再読み込みされた: {env.mock.page_loads}"
    # リポストボタン（メニューを開くボタン）の横には付けない
    assert page.locator("[role=group] img.hide-button").count() == 0


def test_hide_button_blocks(env: Env) -> None:
    for u in users("zombie1", "friend"):
        env.mock.add(u)
    page = env.new_page()
    page.goto("https://x.com/home")
    button = page.locator("img.hide-button").first
    button.wait_for()
    button.click()
    wait_until(lambda: env.mock.user("zombie1").blocked, 5, "ブロックされる")
    wait_until(lambda: env.zombie_ids() == ["@zombie1"], 5, "リストに追加される")
    wait_until(lambda: shown_authors(page) == ["friend"], 5, "押したポストだけが非表示になる")
    assert not env.mock.user("friend").blocked


def test_hide_button_following_cancel(env: Env) -> None:
    """フォロー中の人は確認画面を出し、キャンセルしたらリストから外す"""
    env.mock.add(MockUser("friend", "友達", "1", following=True))
    page = env.new_page()
    page.goto("https://x.com/home")
    page.locator("img.hide-button").first.click()
    page.locator(CONFIRM_DIALOG).get_by_text("キャンセル").click()
    wait_until(lambda: env.zombie_ids() == [], 5, "リストから外れる")
    assert not env.mock.user("friend").blocked
    wait_until(lambda: page.locator("article").first.is_visible(), 3, "再表示される")


def test_hide_button_following_confirm(env: Env) -> None:
    """フォロー中の人は、本人が確認画面で「ブロック」を押すまでブロックしない。押したらリストに残す"""
    env.mock.add(MockUser("friend", "友達", "1", following=True))
    page = env.new_page()
    page.goto("https://x.com/home")
    page.locator("img.hide-button").first.click()
    confirm = page.locator(CONFIRM_DIALOG).get_by_role("button", name="ブロック", exact=True)
    confirm.wait_for()
    pause(1)
    assert not env.mock.user("friend").blocked, "本人が押す前にブロックしている"
    confirm.click()
    wait_until(lambda: env.mock.user("friend").blocked, 5, "ブロックされる")
    # 新UIは再読み込みされないので、確認画面が消えたことをキャンセルと取り違えるとリストから外れる
    pause(1.5)
    assert env.zombie_ids() == ["@friend"]
    wait_until(lambda: not page.locator("article").first.is_visible(), 5, "ポストが非表示になる")


def test_hide_button_does_not_open_post(env: Env) -> None:
    """新UIは、一覧のポストのボタン以外を押すとポストを読み込み始める。非表示ボタンでは起こさない"""
    for u in users("zombie1"):
        env.mock.add(u)
    page = env.new_page()
    page.goto("https://x.com/home")
    page.locator("img.hide-button").first.click()
    wait_until(lambda: env.mock.user("zombie1").blocked, 5, "ブロックされる")
    assert not env.mock.events_of("preload")


def test_hidden_post_leaves_no_gap(env: Env) -> None:
    """ポストを隠すと次のポストが詰まり、リストから外すと元の位置に戻る"""
    zs = users("zombie1", "zombie2")
    for u in zs:
        env.mock.add(u)
    page = env.new_page()
    page.goto("https://x.com/home")
    page.locator("img.hide-button").nth(1).wait_for()

    def top(handle: str) -> float:
        box = page.locator(f"[data-href^='/{handle}/']").bounding_box()
        assert box is not None, f"{handle} が表示されていない"
        return box["y"]

    first, second = top("zombie1"), top("zombie2")
    # ブロックすると X もポストを消すので、まずリストに載せて開き直すだけで確かめる
    env.set_zombies(zs[:1])
    page.reload()
    page.locator("[data-href^='/zombie2/']").wait_for()
    wait_until(lambda: abs(top("zombie2") - first) <= 2, 3, "次のポストが詰まる")
    env.set_zombies([])
    wait_until(lambda: page.locator("[data-href^='/zombie1/']").is_visible(), 3, "再表示される")
    wait_until(lambda: (top("zombie1"), top("zombie2")) == (first, second), 3, "元の位置に戻る")
    page.locator("img.hide-button").first.click()
    wait_until(lambda: env.mock.user("zombie1").blocked, 5, "ブロックされる")
    wait_until(lambda: abs(top("zombie2") - first) <= 2, 3, "ボタンで隠しても次のポストが詰まる")


def test_hide_in_long_list(env: Env) -> None:
    """長い一覧をスクロールしても、隠した人だけが消えたままになる（新UIは画面の外の行を消し、戻ると作り直す）"""
    people = [MockUser(f"user{i:02}", f"{i}人目", str(5000 + i)) for i in range(40)]
    for u in people:
        env.mock.add(u)
    page = env.new_page()
    page.goto("https://x.com/home")
    hidden = {"user01", "user02", "user05"}
    for handle in sorted(hidden):
        page.locator(f"[data-href^='/{handle}/'] img.hide-button").click()
    wait_until(lambda: all(env.mock.user(handle).blocked for handle in hidden), 10, "全員ブロックされる")

    def scroll_to_end(step: int) -> set[str]:
        """端まで少しずつスクロールし、途中で見えた人を返す"""
        shown = set(shown_authors(page))
        for _ in range(60):
            # スクロールに合わせて行が作り直されるのを待つ
            has_moved: bool = page.evaluate("""async (step) => {
              const before = scrollY;
              scrollBy({ top: step, behavior: 'instant' });
              for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
              return scrollY !== before;
            }""", step)
            shown |= set(shown_authors(page))
            if not has_moved:
                return shown
        raise AssertionError("端までスクロールできない")

    others = {u.handle for u in people} - hidden
    for step in (300, -300):
        shown = scroll_to_end(step)
        assert shown == others, f"見えない人: {sorted(others - shown)}、隠れていない人: {sorted(shown & hidden)}"


def test_purge_selects_spam(env: Env) -> None:
    """理由の並びが変わっていてもスパムを選ぶ。レート制限で進まなければ待って再送する"""
    zs = users("zombie1", blocked=True)
    for u in zs:
        env.mock.add(u)
    env.mock.rate_limits = 1
    env.set_zombies(zs)
    page = env.new_page()
    page.goto("https://x.com/zombie1/status/1000?purge-zombie=%40zombie1")
    wait_until(lambda: env.zombie_ids() == [], 60, "通報後にリストから外れる")
    reports = env.mock.events_of("report")
    assert [r["reason"] for r in reports] == [env.mock.reasons[5]], reports
    assert env.mock.events_of("rateLimited"), "レート制限が再現されていない"
    assert not env.mock.events_of("reportStuck")
    assert env.storage_get().get("totalPurgeCountsKey") == 1
    assert "通報しました" in notification(page), notification(page)


def test_purge_blocks_if_not_blocked(env: Env) -> None:
    for u in users("zombie1"):
        env.mock.add(u)
    env.set_zombies(users("zombie1"))
    page = env.new_page()
    page.goto("https://x.com/zombie1/status/1000?purge-zombie=%40zombie1")
    wait_until(lambda: env.zombie_ids() == [], 40, "リストから外れる")
    wait_until(lambda: env.mock.user("zombie1").blocked, 5, "ブロックされる")
    assert "ブロックしました" in notification(page), notification(page)


def test_all_purge(env: Env) -> None:
    """削除済みポストはリストから外して先へ進み、残りを順に通報して止まる"""
    gone, z2, z3 = users("gone", "zombie2", "zombie3", blocked=True)
    gone.unavailable = True
    for u in (gone, z2, z3):
        env.mock.add(u)
    env.set_zombies([gone, z2, z3])
    env.storage_set({"allPurgeRunningKey": True})
    page = env.new_page()
    page.goto("https://x.com/home?all-purge=true")
    wait_until(lambda: env.zombie_ids() == [], 90, "全員処理される")
    wait_until(lambda: env.storage_get().get("allPurgeRunningKey") is False, 10, "実行中フラグが下りる")
    assert sorted(str(r["user"]) for r in env.mock.events_of("report")) == ["zombie2", "zombie3"]
    assert env.storage_get().get("totalPurgeCountsKey") == 2
    wait_until(lambda: "完了" in notification(page), 10, "完了の表示")


def test_all_purge_without_spam_option(env: Env) -> None:
    """スパムの選択肢がなければ、他の理由では報告しない。1人につき3回まで試し、リストに残して終える"""
    for u in users("zombie2", "zombie3", blocked=True):
        env.mock.add(u)
    env.mock.reasons = [r for r in env.mock.reasons if not r.startswith("スパム")]
    env.set_zombies(users("zombie2", "zombie3"))
    page = env.start_all_purge()
    wait_until(env.all_purge_stopped, 60, "最後まで進む")
    assert sorted(env.zombie_ids()) == ["@zombie2", "@zombie3"]
    assert not env.mock.events_of("report") and not env.mock.events_of("reportStuck")
    assert sorted(opened_handles(env)) == ["zombie2"] * 3 + ["zombie3"] * 3, env.mock.page_loads
    assert any("スパム" in text for text in shown_notifications(page)), shown_notifications(page)
    wait_until(lambda: "2人はリストに残しています" in notification(page), 5, "残した人数の表示")


def test_all_purge_retries_until_accepted(env: Env) -> None:
    """報告を断られ続けても途中でやめず、間隔を延ばしながら（2分まで）やり直し、受け付けられたら続きから進む（1.7 は7回で止まっていた）"""
    zs = users("zombie1", "zombie2", "zombie3", blocked=True)
    for u in zs:
        env.mock.add(u)
    env.mock.rate_limits = 9
    env.set_zombies(zs)
    page = env.start_all_purge()
    wait_until(env.all_purge_stopped, 100, "最後まで進む")
    assert retry_waits(page) == [10, 20, 40, 80, 120, 120, 120, 120, 120]
    assert env.zombie_ids() == []
    assert sorted(reported_handles(env)) == ["zombie1", "zombie2", "zombie3"], "同じ人を二重に報告したか、報告していない人がいる"
    assert "一括通報が完了しました" in notification(page), notification(page)


def test_all_purge_retries_every_limit(env: Env) -> None:
    """ページの読み込み・ブロック・報告画面を開くこと・報告を送ることの、どれを断られてもやり直す。
    全員が1回ずつブロック・報告されてからリストを離れる"""
    zs = users("zombie1", "zombie2", "zombie3")
    for u in zs:
        env.mock.add(u)
    env.mock.next_loads = ["error"] * 2
    env.mock.block_limits, env.mock.open_limits, env.mock.rate_limits = 2, 2, 2
    env.set_zombies(zs)
    page = env.start_all_purge()
    wait_until(env.all_purge_stopped, 120, "最後まで進む")
    assert env.zombie_ids() == []
    assert sorted(reported_handles(env)) == sorted(blocked_handles(env)) == ["zombie1", "zombie2", "zombie3"], env.mock.events
    assert all(u.blocked for u in zs)
    shown = "\n".join(shown_notifications(page))
    for reason in ("ページを読み込めません", "ブロックの操作が受け付けられません", "報告が受け付けられません"):
        assert reason in shown, shown


def test_all_purge_outlasts_long_limit(env: Env) -> None:
    """何十回続けて断られても、続ける（以前は、読み込み直しも見つからない人も15回で止めていた）"""
    zs = users(*(f"zombie{i}" for i in range(4)))
    for u in zs:
        env.mock.add(u)
    env.mock.next_loads = ["error"] * 25
    env.mock.block_limits, env.mock.open_limits, env.mock.rate_limits = 10, 10, 10
    env.set_zombies(zs)
    page = env.start_all_purge()
    wait_until(env.all_purge_stopped, 200, "最後まで進む")
    assert env.zombie_ids() == []
    assert len(retry_waits(page)) >= 40, retry_waits(page)
    assert sorted(reported_handles(env)) == sorted(blocked_handles(env)) == [u.handle for u in zs], env.mock.events


def test_all_purge_retries_when_not_answered(env: Env) -> None:
    """X が何も答えず、読み込み中のままになるときも、制限とみなしてやり直す（新UIはエラーの文言を出さない）"""
    zs = users("zombie1", blocked=True)
    env.mock.add(zs[0])
    env.mock.next_loads = ["ok", "stalled"]
    env.set_zombies(zs)
    page = env.start_all_purge()
    wait_until(env.all_purge_stopped, 60, "最後まで進む")
    assert reported_handles(env) == ["zombie1"] and env.zombie_ids() == []
    assert any("ページを読み込めません" in text for text in shown_notifications(page)), shown_notifications(page)
    assert len(retry_waits(page)) == 1


def test_all_purge_outlasts_unknown_failure(env: Env) -> None:
    """誰のメニューも開かないような、理由の分からない失敗が続くときも、あきらめずに続ける"""
    zs = users("zombie1", "zombie2", blocked=True)
    for u in zs:
        env.mock.add(u)
    env.mock.is_menu_broken = True
    env.set_zombies(zs)
    page = env.start_all_purge()
    wait_until(lambda: len(opened_handles(env)) >= 10, 90, "試し続ける")
    assert not env.all_purge_stopped() and sorted(env.zombie_ids()) == ["@zombie1", "@zombie2"]
    env.mock.is_menu_broken = False
    wait_until(env.all_purge_stopped, 40, "最後まで進む")
    assert env.zombie_ids() == [] and sorted(reported_handles(env)) == ["zombie1", "zombie2"]
    assert len(retry_waits(page)) >= 4


def test_all_purge_stops_while_waiting(env: Env) -> None:
    """やり直すまで待っている間も、停止ボタンを押せばすぐに止まる。もう一度始めると続きから進む"""
    zs = users("zombie1", "zombie2", blocked=True)
    for u in zs:
        env.mock.add(u)
    env.mock.rate_limits = 99
    env.set_zombies(zs)
    page = env.start_all_purge()
    wait_until(lambda: "20秒後にリトライします" in notification(page), 40, "2回目の待機")
    env.storage_page().locator("#all-purge-stop-button").click()
    wait_until(lambda: "一括通報を停止しました" in notification(page), 3, "停止の表示")
    loads = len(env.mock.page_loads)
    pause(2)
    assert len(env.mock.page_loads) == loads and sorted(env.zombie_ids()) == ["@zombie1", "@zombie2"]
    env.mock.rate_limits = 0
    env.start_all_purge()
    wait_until(env.all_purge_stopped, 40, "最後まで進む")
    assert sorted(reported_handles(env)) == ["zombie1", "zombie2"] and env.zombie_ids() == []


def test_restart_uses_working_tab(env: Env) -> None:
    """停止を押した直後にまた始めても、作業中のタブがあればそこで続ける（2つのタブで同時に進めると、同じ人を二重に報告する）"""
    zs = users("zombie1", "zombie2", blocked=True)
    for u in zs:
        env.mock.add(u)
    env.set_zombies(zs)
    env.start_all_purge()
    popup = env.storage_page()
    popup.locator("#all-purge-stop-button").wait_for()
    # タブが停止に気付くより早く、続けて押す
    popup.evaluate("() => { for (const id of ['stop-button', 'button']) document.getElementById(`all-purge-${id}`).click(); }")
    wait_until(env.all_purge_stopped, 40, "最後まで進む")
    assert env.zombie_ids() == [] and reported_handles(env) == ["zombie1", "zombie2"]
    assert len([p for p in env.ctx.pages if p.url.startswith("https://x.com/")]) == 1, "タブが増えた"


def test_hide_during_all_purge(env: Env) -> None:
    """一括通報の途中で、別のタブで非表示ボタンを続けて押しても、リストの書き込みがぶつからず、全員が残らず通報される"""
    listed = users("zombie1", "zombie2", "zombie3", blocked=True)
    hidden = [MockUser(f"new{i}", "", str(2000 + i)) for i in range(6)]
    for u in (*listed, *hidden):
        env.mock.add(u)
    env.set_zombies(listed)
    home = env.new_page()
    home.goto("https://x.com/home")
    home.locator("img.hide-button:visible").first.wait_for()
    env.start_all_purge()
    for u in hidden:
        home.locator("article").filter(has_text=f"@{u.handle}").locator("img.hide-button").click()
        pause(0.8)
    wait_until(env.all_purge_stopped, 100, "最後まで進む")
    assert env.zombie_ids() == []
    assert sorted(reported_handles(env)) == sorted(u.handle for u in (*listed, *hidden))


def test_all_purge_goes_past_failing_person(env: Env) -> None:
    """1人だけがいつまでも読み込めなくても、ほかの人は先に通報する。その人もあきらめずに試し続け、読み込めるようになったら通報する"""
    check_failing_person(env, "error")


def test_all_purge_goes_past_refused_person(env: Env) -> None:
    """1人のページだけがいつもブラウザのエラー画面になる場合も、同じようにほかの人から進める"""
    check_failing_person(env, "refused")


def check_failing_person(env: Env, page_load: PageLoad) -> None:
    failing, *rest = zs = users("failing", "zombie1", "zombie2", blocked=True)
    failing.page_load = page_load
    for u in zs:
        env.mock.add(u)
    env.set_zombies(zs)
    env.start_all_purge()
    if page_load == "refused":
        env.watch_often()
    wait_until(lambda: env.zombie_ids() == ["@failing"], 60, "ほかの人が通報される")
    tried = opened_handles(env).count("failing")
    wait_until(lambda: opened_handles(env).count("failing") >= tried + 3, 60, "残った人を試し続ける")
    assert not env.all_purge_stopped() and sorted(reported_handles(env)) == [u.handle for u in rest]
    failing.page_load = "ok"
    wait_until(env.all_purge_stopped, 40, "最後まで進む")
    assert env.zombie_ids() == [] and reported_handles(env)[-1] == "failing"


def test_all_purge_revives_refused_page(env: Env) -> None:
    """最初のページから断られてブラウザのエラー画面になっても、見張り役が開き直して進める"""
    zs = users("zombie1", "zombie2", "zombie3", blocked=True)
    for u in zs:
        env.mock.add(u)
    env.mock.next_loads = ["refused"] * 2
    env.set_zombies(zs)
    page = env.start_all_purge()
    env.watch_often()
    wait_until(env.all_purge_stopped, 100, "最後まで進む")
    assert env.zombie_ids() == [] and reported_handles(env) == ["zombie1", "zombie2", "zombie3"]
    # 終わった後のタブは読み込み直さない
    loads = len(env.mock.page_loads)
    pause(4)
    assert len(env.mock.page_loads) == loads and "完了" in notification(page)


def test_all_purge_resumes_after_extension_update(env: Env) -> None:
    """一括通報の途中で拡張機能が更新されても、見張り役がタブを読み込み直して続きから進む"""
    zs = users("zombie1", "zombie2", "zombie3", blocked=True)
    for u in zs:
        env.mock.add(u)
    env.mock.rate_limits = 1
    env.set_zombies(zs)
    page = env.start_all_purge()
    wait_until(lambda: "リトライします" in notification(page), 40, "やり直すまで待っている")
    # 拡張機能のページも閉じるので、待機に使うページを替える
    _pump[:] = [page]
    env.storage_page().evaluate("() => setTimeout(() => chrome.runtime.reload(), 0)")
    pause(1.5)
    env.watch_often()
    wait_until(env.all_purge_stopped, 60, "最後まで進む")
    assert env.zombie_ids() == [] and sorted(reported_handles(env)) == ["zombie1", "zombie2", "zombie3"]


def test_all_purge_resumes_after_login(env: Env) -> None:
    """途中でログアウトされたら、ログインされるまで待って続きから進む。その間に、見えない人を消えた人と取り違えない"""
    zs = users("zombie1", "zombie2", "zombie3", blocked=True)
    for u in zs:
        env.mock.add(u)
    env.set_zombies(zs)
    page = env.start_all_purge()
    wait_until(lambda: len(env.zombie_ids()) <= 2, 40, "1人目が通報される")
    rest = env.zombie_ids()
    env.set_account("loggedOut")
    wait_until(lambda: "ログインか本人確認を求められています" in notification(page), 60, "ログインを求める表示")
    loads = len(env.mock.page_loads)
    pause(3)
    assert len(env.mock.page_loads) == loads, "ログインの邪魔になるので、待っている間はページを移動しない"
    assert set(env.zombie_ids()) <= set(rest) and not env.all_purge_stopped()
    # 同じタブで、ログインの画面からホームへ移ったことにする
    env.set_account("ok")
    page.goto("https://x.com/home", wait_until="commit")
    wait_until(env.all_purge_stopped, 60, "最後まで進む")
    assert env.zombie_ids() == [] and sorted(reported_handles(env)) == ["zombie1", "zombie2", "zombie3"]


def test_all_purge_resumes_after_unlock(env: Env) -> None:
    """アカウントがロックされ、本人確認の画面へ移されたら、確認が済むまで待って続きから進む"""
    zs = users("zombie1", "zombie2", "zombie3", blocked=True)
    for u in zs:
        env.mock.add(u)
    env.set_zombies(zs)
    page = env.start_all_purge()
    wait_until(lambda: len(env.zombie_ids()) <= 2, 40, "1人目が通報される")
    env.set_account("locked")
    wait_until(lambda: urlparse(page.url).path == LOCKED_PATH, 60, "本人確認の画面へ移される")
    wait_until(lambda: "ログインか本人確認を求められています" in notification(page), 20, "本人確認を求める表示")
    pause(3)
    assert urlparse(page.url).path == LOCKED_PATH and not env.all_purge_stopped()
    env.set_account("ok")
    page.goto("https://x.com/home", wait_until="commit")
    wait_until(env.all_purge_stopped, 60, "最後まで進む")
    assert env.zombie_ids() == [] and sorted(reported_handles(env)) == ["zombie1", "zombie2", "zombie3"]


def test_finished_tab_does_not_restart(env: Env) -> None:
    """終わった後のタブを読み込み直しても、一括通報を始めない（別のタブと同時に進めると、同じ人を二重に報告する）"""
    zs = users("zombie1", "zombie2", blocked=True)
    for u in zs:
        env.mock.add(u)
    env.set_zombies(zs[:1])
    page = env.start_all_purge()
    wait_until(env.all_purge_stopped, 40, "最後まで進む")
    wait_until(lambda: "完了" in notification(page), 5, "完了の表示")
    env.set_zombies(zs[1:])
    env.storage_set({"allPurgeRunningKey": True})
    page.reload()
    pause(4)
    assert reported_handles(env) == ["zombie1"] and env.zombie_ids() == ["@zombie2"]


def test_all_purge_stop_flag(env: Env) -> None:
    """停止ボタン（フラグ）が下りていれば次へ進まない"""
    for u in users("zombie2", "zombie3", blocked=True):
        env.mock.add(u)
    env.set_zombies(users("zombie2", "zombie3"))
    env.storage_set({"allPurgeRunningKey": False})
    page = env.new_page()
    page.goto("https://x.com/zombie2/status/1000?purge-zombie=%40zombie2&all-purge=true")
    wait_until(lambda: "停止" in notification(page), 10, "停止の表示")
    pause(2)
    assert env.zombie_ids() == ["@zombie2", "@zombie3"]
    assert not env.mock.events_of("report")


def test_reload_on_load_error(env: Env) -> None:
    """作業用タブでページを読み込めなかったときだけ再読み込みする"""
    for u in users("zombie1", blocked=True):
        env.mock.add(u)
    env.mock.next_loads = ["error"]
    env.set_zombies(users("zombie1"))
    page = env.new_page()
    page.goto("https://x.com/zombie1/status/1000?purge-zombie=%40zombie1")
    wait_until(lambda: env.zombie_ids() == [], 60, "再読み込み後に通報される")
    assert len(env.mock.page_loads) == 2, env.mock.page_loads


def test_all_purge_renamed(env: Env) -> None:
    """登録した後に ID を変えた人も、ポスト番号で見つけて通報する（1.7 は1人目で止まっていた）"""
    renamed = MockUser("new_name", "改名した人", "2000", blocked=True, old_handle="old_name")
    others = users("zombie2", "zombie3", blocked=True)
    for u in (renamed, *others):
        env.mock.add(u)
    env.import_backup([backup_entry(u) for u in (renamed, *others)])
    assert env.zombie_ids() == ["@old_name", "@zombie2", "@zombie3"]
    env.start_all_purge()
    wait_until(env.all_purge_stopped, 60, "最後まで進む")
    assert [r["user"] for r in env.mock.events_of("report")] == ["new_name", "zombie2", "zombie3"]
    assert env.zombie_ids() == []


def test_purge_edited_post(env: Env) -> None:
    """編集されたポストは時刻のリンクが編集履歴になるが、それでも見つけて通報する"""
    edited = MockUser("zombie1", "ゾンビ1号", "1000", blocked=True, edited=True)
    env.mock.add(edited)
    env.set_zombies([edited])
    page = env.new_page()
    page.goto("https://x.com/zombie1/status/1000?purge-zombie=%40zombie1")
    wait_until(lambda: env.zombie_ids() == [], 30, "通報される")
    assert [r["user"] for r in env.mock.events_of("report")] == ["zombie1"]


def test_purge_rebuilt_post(env: Env) -> None:
    """メニューを開いている間に X がポストを作り直しても、探し直して通報・ブロックする"""
    for u in users("zombie1"):
        env.mock.add(u)
    env.mock.rebuild = "menuOpened"
    env.set_zombies(users("zombie1"))
    page = env.new_page()
    page.goto("https://x.com/zombie1/status/1000?purge-zombie=%40zombie1")
    wait_until(lambda: env.zombie_ids() == [], 20, "リストから外れる")
    assert env.mock.events_of("rebuilt"), "作り直しが再現されていない"
    assert len(env.mock.events_of("report")) == 1 and env.mock.user("zombie1").blocked


def test_trash_rebuilt_post(env: Env) -> None:
    """メニューを開いている間に X がポストを作り直しても、探し直してブロックを解除する"""
    for u in users("zombie1", blocked=True):
        env.mock.add(u)
    env.mock.rebuild = "menuOpened"
    page = env.new_page()
    page.goto("https://x.com/zombie1/status/1000?remove-zombie=%40zombie1")
    wait_until(lambda: not env.mock.user("zombie1").blocked, 20, "ブロック解除される")
    wait_until(lambda: "ブロックを解除し、" in notification(page), 10, "解除できた旨の表示")
    assert env.mock.events_of("rebuilt"), "作り直しが再現されていない"


def test_trash_rebuilt_after_unblock(env: Env) -> None:
    """ブロックを解除した直後に X がポストを作り直しても、「ブロックしていなかった」と取り違えない"""
    for u in users("zombie1", blocked=True):
        env.mock.add(u)
    env.mock.rebuild = "unblocked"
    page = env.new_page()
    page.goto("https://x.com/zombie1/status/1000?remove-zombie=%40zombie1")
    wait_until(lambda: "リストから" in notification(page), 20, "結果の表示")
    assert env.mock.events_of("rebuilt"), "作り直しが再現されていない"
    assert "ブロックを解除し、" in notification(page), notification(page)
    assert not env.mock.user("zombie1").blocked


def test_trash_unblocks_renamed(env: Env) -> None:
    """ID を変えた人もゴミ箱でブロックを解除できる"""
    env.mock.add(MockUser("new_name", "改名した人", "2000", blocked=True, old_handle="old_name"))
    page = env.new_page()
    page.goto("https://x.com/old_name/status/2000?remove-zombie=%40old_name")
    wait_until(lambda: not env.mock.user("new_name").blocked, 20, "ブロック解除される")
    wait_until(lambda: "ブロックを解除し" in notification(page), 10, "解除できた旨の表示")


def test_handle_like_menu_words(env: Env) -> None:
    """ID に report や block が入っていても、メニューの項目を取り違えない（1.7 は通報せずにブロックを解除していた）"""
    reported, hidden = MockUser("Block_Report", "", "2000", blocked=True), MockUser("Unblock_Report", "", "2001")
    env.mock.add(reported)
    env.set_zombies([reported])
    page = env.new_page()
    page.goto("https://x.com/Block_Report/status/2000?purge-zombie=%40Block_Report")
    wait_until(lambda: env.zombie_ids() == [], 30, "通報される")
    env.mock.users.clear()
    env.mock.add(hidden)
    page.goto("https://x.com/home")
    page.locator("img.hide-button").first.click()
    wait_until(lambda: hidden.blocked, 5, "ブロックされる")
    pause(0.5)
    assert [e["type"] for e in env.mock.events if e["type"] in ("report", "block", "follow")] == ["report", "block"]


def test_display_name_like_handle(env: Env) -> None:
    """表示名が "@別の文字列" でも ID と取り違えない（1.7 の旧UIでは登録も通報もできなかった）"""
    env.mock.add(MockUser("zombie1", "@Zombie", "1000", text="こんにちは"))
    page = env.new_page()
    page.goto("https://x.com/home")
    page.locator("img.hide-button").first.click()
    wait_until(lambda: env.zombie_ids() == ["@zombie1"], 5, "正しい ID で登録される")
    wait_until(lambda: env.mock.user("zombie1").blocked, 5, "ブロックされる")
    page.goto("https://x.com/zombie1/status/1000?purge-zombie=%40zombie1")
    wait_until(lambda: env.zombie_ids() == [], 30, "通報される")
    assert [r["user"] for r in env.mock.events_of("report")] == ["zombie1"]


def test_other_tombstones_are_not_target(env: Env) -> None:
    """同じスレッドにいる他の人の「表示できません」を対象のものと取り違えて、通報せずにリストから外さない"""
    zs = users("zombie1", "zombie2", "zombie3", blocked=True)
    for u in zs:
        env.mock.add(u)
    env.mock.focal_delay_ms = 1000
    env.set_zombies(zs[:1])
    page = env.new_page()
    page.goto("https://x.com/zombie1/status/1000?purge-zombie=%40zombie1")
    wait_until(lambda: env.zombie_ids() == [], 30, "リストから外れる")
    assert [r["user"] for r in env.mock.events_of("report")] == ["zombie1"]


def test_all_purge_unavailable_in_thread(env: Env) -> None:
    """凍結・非公開・削除などで、スレッドの中で文言に置き換わっている人はリストから外して先へ進む"""
    notices = [
        "凍結されたアカウントによるポストです。",
        "非公開アカウントによるポストです。",
        "このポストはXルールに違反しています。",
        "このポストは、ポストの作成者により削除されました。",
        "このアカウントの所有者はポストを表示できるアカウントを制限しているため、このポストを表示できません。",
        "This Post is from a suspended account.",
    ]
    gone = [MockUser(f"gone{i}", "", str(3000 + i), blocked=True, tombstone=t) for i, t in enumerate(notices)]
    last = users("zombie1", blocked=True)
    for u in (*gone, *last):
        env.mock.add(u)
    env.set_zombies([*gone, *last])
    env.storage_page().reload()
    env.start_all_purge()
    wait_until(env.all_purge_stopped, 60, "最後まで進む")
    assert env.zombie_ids() == []
    assert [r["user"] for r in env.mock.events_of("report")] == ["zombie1"]


def test_all_purge_skips_unknown(env: Env) -> None:
    """対象を見つけられず、表示できないとも言い切れない人は、リストに残して（最後に回して）先へ進む"""
    unknown = MockUser("unknown", "", "3000", blocked=True, tombstone=BLOCKED_REPLY)
    rest = users("zombie1", "zombie2", blocked=True)
    for u in (unknown, *rest):
        env.mock.add(u)
    env.set_zombies([unknown, *rest])
    env.storage_page().reload()
    page = env.start_all_purge()
    wait_until(env.all_purge_stopped, 60, "最後まで進む")
    assert env.zombie_ids() == ["@unknown"]
    assert [r["user"] for r in env.mock.events_of("report")] == ["zombie1", "zombie2"]
    wait_until(lambda: "1人はリストに残しています" in notification(page), 5, "残した人数の表示")


def test_all_purge_many_unknown(env: Env) -> None:
    """対象の見つからない人が何人続いても止まらず、残りの人を通報する。見つからない人はリストに残す（以前は15人で止めていた）"""
    unknown = [MockUser(f"u{i}", "", str(3000 + i), blocked=True, tombstone=BLOCKED_REPLY) for i in range(17)]
    zs = [*unknown, *users("zombie1", blocked=True)]
    for u in zs:
        env.mock.add(u)
    env.set_zombies(zs)
    page = env.start_all_purge()
    wait_until(env.all_purge_stopped, 90, "最後まで進む")
    assert reported_handles(env) == ["zombie1"]
    assert sorted(env.zombie_ids()) == sorted(f"@{u.handle}" for u in unknown)
    wait_until(lambda: "17人はリストに残しています" in notification(page), 5, "残した人数の表示")


def test_hidden_tab_keeps_zombie(env: Env) -> None:
    """背面のタブでは X の描画が途中で止まることがあるので、「凍結された」などの文言があってもリストから外さず、
    あきらめもしない。表に出たら続きから進む"""
    gone = MockUser("gone", "", "3000", blocked=True, tombstone="凍結されたアカウントによるポストです。")
    rest = users("zombie1", blocked=True)
    for u in (gone, *rest):
        env.mock.add(u)
    env.set_zombies([gone, *rest])
    page = env.start_all_purge()
    # 表に出ているときは3回であきらめる。本物の新UIでは、1回に15秒かかる
    wait_until(lambda: opened_handles(env).count("gone") >= 4, 90, "見つからない人を試し続ける")
    assert env.zombie_ids() == ["@gone"] and not env.all_purge_stopped()
    assert reported_handles(env) == ["zombie1"]
    page.evaluate("() => sessionStorage.setItem('zh-test-visible', '1')")
    wait_until(env.all_purge_stopped, 40, "表に出たら最後まで進む")
    assert env.zombie_ids() == []


def test_blank_page_keeps_zombie(env: Env) -> None:
    """空のページしか返らないときは、リストから外さずに読み込み直す"""
    zs = users("zombie1", blocked=True)
    env.mock.add(zs[0])
    env.mock.next_loads = ["blank"]
    env.set_zombies(zs)
    page = env.new_page()
    page.goto("https://x.com/zombie1/status/1000?purge-zombie=%40zombie1")
    wait_until(lambda: "リトライします" in notification(page), 25, "やり直すまで待っている")
    assert env.zombie_ids() == ["@zombie1"]
    wait_until(lambda: env.zombie_ids() == [], 30, "読み込み直して通報される")
    assert len(env.mock.events_of("report")) == 1


def test_reload_waits_longer(env: Env) -> None:
    """読み込みが止められている間は、間隔を延ばしながら読み込み直す（1.7 は待たずに41回繰り返して止まっていた）"""
    zs = users("zombie1", blocked=True)
    env.mock.add(zs[0])
    env.mock.next_loads = ["error"] * 2
    env.set_zombies(zs)
    page = env.new_page()
    page.goto("https://x.com/zombie1/status/1000?purge-zombie=%40zombie1")
    wait_until(lambda: env.zombie_ids() == [], 70, "読み込めるようになったら通報される")
    first, second = (b - a for a, b in zip(env.mock.load_times, env.mock.load_times[1:]))
    assert first >= 10 and second >= 20, env.mock.load_times


# 画面が暗くなったか・確認画面が見えたか・スクロールバーが消えたかを、描画のたびに記録する
RECORD_OVERLAYS = """() => {
  const opacity = (e) => {
    let value = 1;
    for (let n = e; n; n = n.parentElement) {
      const style = getComputedStyle(n);
      if (style.display === 'none' || style.visibility === 'hidden') return 0;
      value *= Number(style.opacity);
    }
    return value;
  };
  const record = { frames: 0, existing: 1, added: 0, menuFrames: 0, menu: 0, scrollLocked: false };
  globalThis.overlayRecord = record;
  const tick = () => {
    record.scrollLocked ||= document.body.style.overflow === 'hidden';
    for (const e of document.querySelectorAll("[data-testid=mask], [data-slot=xds-modal-backdrop], [role=alertdialog], [role=dialog]")) {
      if (e.closest('[data-existing]')) { record.existing = Math.min(record.existing, opacity(e)); continue; }
      record.frames++;
      record.added = Math.max(record.added, opacity(e));
    }
    for (const e of document.querySelectorAll("[role=menu]")) {
      record.menuFrames++;
      record.menu = Math.max(record.menu, opacity(e));
    }
    requestAnimationFrame(tick);
  };
  tick();
}"""


def test_block_does_not_flash(env: Env) -> None:
    """非表示ボタンを押しても画面が暗くならず、メニューも確認画面も見えず、スクロールバーも消えない。先に開いていた画面は隠さない"""
    for u in users("zombie1", "zombie2"):
        env.mock.add(u)
    # 普通は描画される前に閉じるので、処理が遅いときのように、しばらく出たままにする
    env.mock.confirm_delay_ms = 200
    page = env.new_page()
    page.goto("https://x.com/home")
    page.locator("img.hide-button").first.wait_for()
    # 画像の拡大表示など、同じ仕組みで先に開いている画面
    page.evaluate("""(isNew) => {
      const html = isNew ? '<div data-slot="xds-modal-backdrop"></div>' : '<div data-testid="mask"></div>';
      const root = document.createElement('div');
      root.dataset.existing = '';
      root.innerHTML = html;
      (isNew ? document.body : document.getElementById('layers')).append(root);
    }""", env.mock.mode == "new")
    page.evaluate(RECORD_OVERLAYS)
    page.locator("img.hide-button").first.click()
    wait_until(lambda: env.mock.user("zombie1").blocked, 5, "ブロックされる")
    pause(1)
    record = page.evaluate("() => globalThis.overlayRecord")
    # 本物の新UIは遅らせられないので、描画される前に閉じることがある
    if env.mock.events_of("menuOpened"):
        assert record["frames"] > 0, "確認画面が出ていない"
        assert record["menuFrames"] > 0 or env.mock.mode == "old", "メニューが出ていない"
    assert record["added"] == 0 and record["existing"] == 1 and record["menu"] == 0, record
    assert not record["scrollLocked"], "スクロールバーが一瞬消えた"
    # 後片付けされ、次に開く確認画面は普通に見える
    assert page.locator("[data-zombie-hunter-hidden]").count() == 0


def test_double_click_hide_button(env: Env) -> None:
    """同じボタンを素早く2回押しても、処理は1回だけ"""
    for u in users("zombie1", "zombie2"):
        env.mock.add(u)
    page = env.new_page()
    page.goto("https://x.com/home")
    page.locator("img.hide-button").first.wait_for()
    page.evaluate("() => { const b = document.querySelector('img.hide-button'); b.click(); setTimeout(() => b.click(), 150); }")
    wait_until(lambda: env.mock.user("zombie1").blocked, 5, "ブロックされる")
    pause(4)
    assert [e["type"] for e in env.mock.events if e["type"] != "menuOpened"] == ["block"], env.mock.events
    # メニューを開いた記録は模擬ページにしかない
    assert len(env.mock.events_of("menuOpened")) <= 1, env.mock.events
    assert env.zombie_ids() == ["@zombie1"] and notification(page) == ""


def test_click_through_hidden_overlay(env: Env) -> None:
    """隠している背景は画面全体を覆うが、その間に別のポストのボタンを押しても無視されない"""
    for u in users("zombie1", "zombie2", "zombie3"):
        env.mock.add(u)
    env.mock.confirm_delay_ms = 500
    page = env.new_page()
    page.goto("https://x.com/home")
    page.locator("img.hide-button").nth(2).wait_for()
    page.locator("img.hide-button").first.click()
    # 前のポストが消えて位置がずれるので、並び直した後の位置を調べて押す
    page.wait_for_timeout(100)
    page.mouse.move(*button_center(page, 1))
    press_mouse(page)
    wait_until(lambda: env.mock.user("zombie1").blocked and env.mock.user("zombie3").blocked, 8, "両方ブロックされる")
    assert sorted(env.zombie_ids()) == ["@zombie1", "@zombie3"]


def test_hide_two_posts_quickly(env: Env) -> None:
    """続けて2人のボタンを押しても、両方ブロックされる"""
    for u in users("zombie1", "zombie2"):
        env.mock.add(u)
    page = env.new_page()
    page.goto("https://x.com/home")
    page.locator("img.hide-button").nth(1).wait_for()
    page.evaluate("() => document.querySelectorAll('img.hide-button').forEach((b, i) => setTimeout(() => b.click(), i * 150))")
    wait_until(lambda: env.mock.user("zombie1").blocked and env.mock.user("zombie2").blocked, 8, "両方ブロックされる")
    assert sorted(env.zombie_ids()) == ["@zombie1", "@zombie2"]


def test_hide_in_a_row(env: Env) -> None:
    """ポインターを動かさずに続けて押すと、1回につき1人ずつ消えてブロックされる。少しずれてもポストを開かない"""
    people = [MockUser(f"user{i:02}", f"{i}人目", str(5000 + i), reposted=i % 3 == 1) for i in range(26)]
    for u in people:
        env.mock.add(u)
    page = env.new_page()
    page.goto("https://x.com/home")
    page.locator("img.hide-button").nth(3).wait_for()
    pressed, rest = people[:20], people[20:]
    press_down_the_row(page, len(pressed))
    wait_until(lambda: all(u.blocked for u in pressed), 10, "全員ブロックされる")
    pause(1)
    assert blocked_handles(env) == [u.handle for u in pressed]
    assert sorted(env.zombie_ids()) == [f"@{u.handle}" for u in pressed]
    assert shown_authors(page)[0] == rest[0].handle, shown_authors(page)
    assert page.url == "https://x.com/home" and notification(page) == "", (page.url, notification(page))


def test_hide_in_a_row_on_slow_computer(env: Env) -> None:
    """パソコンが遅くても、人が押すように続けて押した分を取りこぼさない（押し下げてから離すまでの間にメニューが閉じると、click は来ない）"""
    people = users(*(f"user{i}" for i in range(10)))
    for u in people:
        env.mock.add(u)
    page = env.new_page()
    page.goto("https://x.com/home")
    page.locator("img.hide-button").nth(3).wait_for()
    pressed, rest = people[:7], people[7:]
    # playwright の型では、送る内容が中身の分からない Dict になっている
    env.ctx.new_cdp_session(page).send("Emulation.setCPUThrottlingRate", {"rate": 4})  # pyright: ignore[reportUnknownMemberType]
    press_down_the_row(page, len(pressed), interval_ms=80, hold_ms=80)
    wait_until(lambda: all(u.blocked for u in pressed), 15, "全員ブロックされる")
    pause(1)
    assert blocked_handles(env) == [u.handle for u in pressed]
    assert shown_authors(page)[0] == rest[0].handle, shown_authors(page)
    assert page.url == "https://x.com/home" and notification(page) == "", (page.url, notification(page))


def test_menu_closes_while_pressing(env: Env) -> None:
    """押し下げてから離すまでの間に、隠した確認画面が閉じても、押し下げたときに見えていたものを押したことにする"""
    for u in users("zombie1", "zombie2", "friend1", "friend2"):
        env.mock.add(u)
    env.mock.confirm_delay_ms = 400
    page = env.new_page()
    page.goto("https://x.com/home")
    page.locator("img.hide-button").nth(3).wait_for()
    hidden_confirm = page.locator("[data-zombie-hunter-hidden]", has=page.locator(CONFIRM_DIALOG))

    def press_until_closed() -> None:
        hidden_confirm.wait_for(state="attached")
        page.mouse.down()
        hidden_confirm.wait_for(state="detached")
        page.mouse.up()

    page.mouse.move(*button_center(page, 0))
    press_mouse(page)
    press_until_closed()
    # 続けて、別の人のポストの本文を押す
    text = page.locator("article:visible", has_text="friend2").get_by_text("ゾンビのポスト").bounding_box()
    assert text is not None
    page.mouse.move(text["x"] + 5, text["y"] + text["height"] / 2)
    press_until_closed()
    wait_until(lambda: page.url.endswith(env.mock.user("friend2").status_path), 3, "押したポストが開く")
    assert blocked_handles(env) == ["zombie1", "zombie2"] and notification(page) == "", notification(page)


def test_press_moved_away(env: Env) -> None:
    """ボタンを押し下げたまま別の場所へ動かして離したら、何もしない"""
    for u in users("zombie1", "zombie2"):
        env.mock.add(u)
    page = env.new_page()
    page.goto("https://x.com/home")
    page.locator("img.hide-button").nth(1).wait_for()
    x, y = button_center(page, 0)
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x - 300, y + 5)
    page.mouse.up()
    pause(1)
    assert blocked_handles(env) == env.zombie_ids() == [] and page.url == "https://x.com/home", page.url
    assert shown_authors(page) == ["zombie1", "zombie2"]


def test_page_shifts_while_pressing(env: Env) -> None:
    """押している間に一覧がずれても、離したときに下にいた別の人をブロックしない"""
    for u in users("friend1", "zombie1", "friend2"):
        env.mock.add(u)
    page = env.new_page()
    page.goto("https://x.com/home")
    page.locator("img.hide-button").nth(2).wait_for()
    (_, above), (x, y) = button_center(page, 0), button_center(page, 1)
    page.mouse.move(x, y)
    page.mouse.down()
    page.evaluate("(shift) => { document.body.style.paddingTop = `${shift}px`; }", y - above)
    assert abs(button_center(page, 0)[1] - y) < 2, "一覧がずれていない"
    page.mouse.up()
    wait_until(lambda: env.mock.user("zombie1").blocked, 5, "押した人がブロックされる")
    pause(1)
    assert blocked_handles(env) == ["zombie1"] and env.zombie_ids() == ["@zombie1"]


def test_hide_in_a_row_ignores_other_content(env: Env) -> None:
    """続けて押している途中でボタンのないものに当たっても、それを押したことにしない（X に渡すとポストなどが開く）"""
    first, other, last = users("zombie1", "other", "zombie2")
    other.menuless = True
    for u in (first, other, last):
        env.mock.add(u)
    page = env.new_page()
    page.goto("https://x.com/home")
    page.locator("img.hide-button").nth(1).wait_for()
    page.mouse.move(*button_center(page, 0))
    press_repeatedly(page, 4)
    pause(1)
    assert blocked_handles(env) == ["zombie1"] and page.url == "https://x.com/home", page.url
    # 少し経ってから押したときは、普通に開く
    press_mouse(page)
    wait_until(lambda: page.url.endswith(other.status_path), 3, "ポストが開く")


def test_hide_in_a_row_does_not_answer_confirm(env: Env) -> None:
    """続けて押している途中でフォロー中の人に当たっても、勢いで確認画面に答えたことにならない"""
    zombie, friend, *rest = users("zombie1", "friend", "zombie2", "zombie3")
    friend.following = True
    for u in (zombie, friend, *rest):
        env.mock.add(u)
    page = env.new_page()
    page.goto("https://x.com/home")
    page.locator("img.hide-button").nth(3).wait_for()
    page.evaluate(RECORD_OVERLAYS)
    page.mouse.move(*button_center(page, 0))
    # 確認画面が出るまで押し続け、出てからも勢いで3回押す
    count = 0
    while page.evaluate("() => globalThis.overlayRecord.added") == 0:
        press_repeatedly(page, 1)
        count += 1
        assert count < 30, "確認画面が出ない"
    press_repeatedly(page, 3, interval_ms=30)
    pause(0.5)
    record = page.evaluate("() => globalThis.overlayRecord")
    assert record["added"] == 1 and record["menu"] == 0, f"確認画面が見えない: {record}"
    registered = env.zombie_ids()
    assert blocked_handles(env) == ["zombie1"]
    assert "@friend" in registered and len(registered) <= count, f"確認画面が出た後に押した分も登録された: {registered}"
    page.locator(CONFIRM_DIALOG).get_by_text("キャンセル").click()
    wait_until(lambda: env.zombie_ids() == [i for i in registered if i != "@friend"], 5, "リストから外れる")
    wait_until(lambda: "friend" in shown_authors(page), 3, "再表示される")
    assert not friend.blocked and page.evaluate("() => document.body.style.overflow") == ""


def test_open_post_right_after_hide(env: Env) -> None:
    """ボタンを押した直後に別のポストを押したら、ブロックしてから開く（1.7 は先に開いてしまい、ブロックできなかった）"""
    for u in users("zombie1", "friend1", "friend2", "friend3"):
        env.mock.add(u)
    env.mock.menu_load_ms = env.mock.confirm_delay_ms = 300
    page = env.new_page()
    page.goto("https://x.com/home")
    page.locator("img.hide-button").nth(3).wait_for()
    text = page.get_by_text("ゾンビのポスト").nth(1).bounding_box()
    assert text is not None
    page.mouse.move(*button_center(page, 0))
    press_mouse(page)
    page.mouse.move(text["x"] + 5, text["y"] + text["height"] / 2)
    press_mouse(page)
    wait_until(lambda: "/status/" in page.url, 5, "押したポストが開く")
    wait_until(lambda: env.mock.user("zombie1").blocked, 3, "ブロックされる")
    pause(1)
    assert blocked_handles(env) == ["zombie1"] and notification(page) == "", notification(page)
    assert page.url.split("/")[3].startswith("friend"), page.url


def test_scroll_right_after_hide(env: Env) -> None:
    """押した直後に大きくスクロールしても、ブロックが終わるまでページを動かさない（新UIは画面の外のポストを取り除くので、メニューが閉じてしまう）"""
    for u in users(*(f"zombie{i}" for i in range(1, 31))):
        env.mock.add(u)
    env.mock.menu_load_ms = env.mock.confirm_delay_ms = 400
    page = env.new_page()
    page.goto("https://x.com/home")
    page.locator("img.hide-button").nth(3).wait_for()
    page.evaluate(RECORD_OVERLAYS)
    page.mouse.move(*button_center(page, 0))
    press_mouse(page)
    page.wait_for_timeout(100)
    for _ in range(5):
        page.mouse.wheel(0, 500)
        page.wait_for_timeout(20)
    # 本物の新UIは遅らせられないので、スクロールする前にブロックし終えている
    if env.mock.events_of("menuOpened"):
        assert page.evaluate("() => scrollY") == 0, "ブロックする前にスクロールした"
    wait_until(lambda: blocked_handles(env) == ["zombie1"], 5, "ブロックされる")
    pause(0.5)
    assert notification(page) == "" and not page.evaluate("() => globalThis.overlayRecord.scrollLocked")
    before: float = page.evaluate("() => scrollY")
    page.mouse.wheel(0, 300)
    wait_until(lambda: page.evaluate("() => scrollY") > before, 3, "ブロックした後はスクロールできる")


def test_failure_message_disappears(env: Env) -> None:
    """ブロックできなかったときの赤い表示は、しばらくすると消える（1.7 は残り続けた）"""
    for u in users("zombie1", "zombie2"):
        env.mock.add(u)
    page = env.new_page()
    page.goto("https://x.com/home")
    page.locator("img.hide-button").nth(1).wait_for()
    # メニューを開くボタンを見つけられないようにする
    page.evaluate("""() => document.querySelectorAll('[data-testid=caret], button[aria-haspopup=menu]').forEach((b) => {
      b.removeAttribute('data-testid');
      b.removeAttribute('aria-haspopup');
    })""")
    page.locator("img.hide-button").first.click()
    wait_until(lambda: "@zombie1 をブロックできませんでした" in notification(page), 3, "失敗の表示")
    assert env.zombie_ids() == ["@zombie1"]
    wait_until(lambda: notification(page) == "", 8, "表示が消える")


def test_hide_after_extension_update(env: Env) -> None:
    """拡張機能を更新した後の、開いたままのページで押したら、再読み込みを促すだけで何もしない（リストに残せないため）"""
    for u in users("zombie1", "zombie2"):
        env.mock.add(u)
    page = env.new_page()
    page.goto("https://x.com/home")
    page.locator("img.hide-button").nth(1).wait_for()
    # 拡張機能のページも閉じるので、待機に使うページを替える
    _pump[:] = [page]
    env.storage_page().evaluate("() => setTimeout(() => chrome.runtime.reload(), 0)")
    pause(1.5)
    page.locator("img.hide-button").first.click()
    wait_until(lambda: "再読み込みしてください" in notification(page), 3, "再読み込みを促す表示")
    pause(1)
    assert not env.mock.user("zombie1").blocked and shown_authors(page) == ["zombie1", "zombie2"]


def test_hide_reply_keeps_focus(env: Env) -> None:
    """ポストのページで返信を隠しても、元のポストの投稿者にフォーカスが移らない（プロフィールの吹き出しが開いてしまう）"""
    for u in users("zombie1", "zombie2"):
        env.mock.add(u)
    page = env.new_page()
    page.goto(f"https://x.com{env.mock.root.status_path}")
    page.locator("img.hide-button").nth(2).wait_for()
    if env.mock.mode == "new":
        # 新UIは、ページを開いて少し経つと、元のポストにフォーカスを移す
        wait_until(lambda: page.evaluate("() => document.activeElement !== document.body"), 5, "最初のフォーカス")
    press_down_the_row(page, 2, first=1)
    wait_until(lambda: blocked_handles(env) == ["zombie1", "zombie2"], 5, "2人ともブロックされる")
    pause(1)
    assert page.evaluate("() => document.activeElement === document.body"), \
        page.evaluate("() => document.activeElement.outerHTML.slice(0, 200)")
    assert shown_authors(page) == [env.mock.root.handle]


def test_hide_on_large_page(env: Env) -> None:
    """要素の多いページでも固まらない（ページ全体に効くスタイルを足して隠すと、本物の旧UIでは1回につき5秒ほど固まる）"""
    for u in users("zombie1", "zombie2"):
        env.mock.add(u)
    page = env.new_page()
    page.goto("https://x.com/home")
    page.locator("img.hide-button").nth(1).wait_for()
    page.evaluate("""() => {
      const root = document.body.appendChild(document.createElement('div'));
      for (let i = 0; i < 300; i++) {
        let parent = root;
        for (let depth = 0; depth < 30; depth++) parent = parent.appendChild(document.createElement('div'));
      }
    }""")
    pause(1)
    page.evaluate("""() => {
      const durations = globalThis.longTasks = [];
      new PerformanceObserver((list) => durations.push(...list.getEntries().map((e) => e.duration))).observe({ type: 'longtask' });
    }""")
    page.locator("img.hide-button").first.click(timeout=20000)
    wait_until(lambda: env.mock.user("zombie1").blocked, 10, "ブロックされる")
    pause(1.5)
    durations: list[float] = page.evaluate("() => globalThis.longTasks")
    assert max(durations, default=0) < 600, f"固まった時間（ミリ秒）: {durations}"


def test_hide_with_slow_storage(env: Env) -> None:
    """保存されているリストの確認（0.5秒ごと）と、ボタンによる追加が重なっても、押した人が消えない"""
    zs = users("zombie1", "zombie2", "zombie3")
    for u in zs:
        env.mock.add(u)
    page = env.new_page()
    page.goto("https://x.com/home")
    page.locator("img.hide-button").nth(2).wait_for()
    page.evaluate("() => document.querySelectorAll('img.hide-button').forEach((b, i) => setTimeout(() => b.click(), i * 150))")
    wait_until(lambda: all(env.mock.user(u.handle).blocked for u in zs), 15, "全員ブロックされる")
    pause(1.5)
    assert sorted(env.zombie_ids()) == ["@zombie1", "@zombie2", "@zombie3"]
    assert page.locator("article:visible").count() == 0


def test_hide_in_two_tabs(env: Env) -> None:
    """2つのタブで1人ずつ隠しても、両方リストに残る（1.7 は後から押したタブの内容で上書きしていた）"""
    for u in users("zombie1", "zombie2"):
        env.mock.add(u)
    first, second = env.new_page(), env.new_page()
    for page in (first, second):
        page.goto("https://x.com/home")
        page.locator("img.hide-button").nth(1).wait_for()
    first.locator("img.hide-button").nth(0).click()
    wait_until(lambda: env.mock.user("zombie1").blocked, 5, "1人目がブロックされる")
    second.locator("img.hide-button").nth(1).click()
    wait_until(lambda: env.mock.user("zombie2").blocked, 5, "2人目がブロックされる")
    assert sorted(env.zombie_ids()) == ["@zombie1", "@zombie2"]


def test_popup_trash_removes_then_unblocks(env: Env) -> None:
    """ゴミ箱はブロック解除の成否によらずリストから外し、その後ブロックを解除する"""
    for u in users("zombie1", blocked=True):
        env.mock.add(u)
    env.set_zombies(users("zombie1"))
    popup = env.storage_page()
    popup.reload()
    popup.locator("#purge-open-button").click()
    with env.ctx.expect_page() as new_page:
        popup.locator(".remove-user").first.click()
    wait_until(lambda: env.zombie_ids() == [], 3, "すぐにリストから外れる")
    wait_until(lambda: popup.locator("#no-zombies").is_visible(), 3, "一覧が「なし」になる")
    wait_until(lambda: not env.mock.user("zombie1").blocked, 30, "ブロック解除される")
    assert "remove-zombie" in new_page.value.url
    # 新UIは確認画面なしで解除されるので、確認画面が出なくても成功として扱えること
    wait_until(lambda: "ブロックを解除し、リストから削除しました" in notification(new_page.value), 10, "解除できた旨の表示")


def test_trash_does_not_block_unblocked_user(env: Env) -> None:
    """ブロックしていない人をゴミ箱で消しても、逆にブロックしない（1.6 はブロック／解除を区別せず押していた）"""
    for u in users("zombie1", blocked=False):
        env.mock.add(u)
    page = env.new_page()
    page.goto("https://x.com/zombie1/status/1000?remove-zombie=%40zombie1")
    wait_until(lambda: "ブロックしていなかった" in notification(page), 30, "何もしない旨の表示")
    assert not env.mock.user("zombie1").blocked
    assert not env.mock.events_of("block")


def test_trash_retries_until_accepted(env: Env) -> None:
    """ゴミ箱でのブロック解除も、断られたら、できるまでやり直す（以前は、断られても「解除した」と表示していた）"""
    for u in users("zombie1", blocked=True):
        env.mock.add(u)
    env.mock.block_limits = 3
    page = env.new_page()
    page.goto("https://x.com/zombie1/status/1000?remove-zombie=%40zombie1")
    wait_until(lambda: "ブロックを解除し、" in notification(page), 60, "解除できた旨の表示")
    assert not env.mock.user("zombie1").blocked and not blocked_handles(env)
    assert retry_waits(page) == [10, 20, 40]


def test_popup_clear_all(env: Env) -> None:
    env.set_zombies(users("zombie1", "zombie2"))
    popup = env.storage_page()
    popup.reload()
    popup.locator("#purge-open-button").click()
    popup.locator("#clear-zombies-button").click()
    pause(0.5)
    assert env.zombie_ids() == ["@zombie1", "@zombie2"], "1回目で消えてはいけない"
    popup.locator("#clear-zombies-button").click()
    wait_until(lambda: env.zombie_ids() == [], 3, "2回目で空になる")
    wait_until(lambda: popup.locator("#zombies-num").text_content() == "0", 3, "人数表示が0になる")


def test_popup_escapes_html(env: Env) -> None:
    """ポスト本文の HTML をポップアップで解釈しない"""
    u = MockUser("zombie1", "<b>名前</b>", "1", text='<img src=x onerror="document.title=1">本文')
    env.set_zombies([u])
    popup = env.storage_page()
    popup.reload()
    popup.locator("#purge-open-button").click()
    assert popup.locator("#zombie-list img").count() == 0
    assert "<b>名前</b>" in (popup.locator(".zombie-name").first.text_content() or "")



def test_popup_fits_long_names(env: Env) -> None:
    """空白のない長い名前・ID・本文でも、ボタンがポップアップの幅（ブラウザはページが求める幅で開く）に収まる"""
    env.set_zombies([
        MockUser("abcdefghijklmno_123", "13冊28万部著者　岡崎かつひろ【公式】ビジネス書", "1"),
        MockUser("Zz_very_long_name_x", "VeryLongDisplayNameWithoutSpacesAtAll", "2",
                 text="https://example.com/averyveryverylongurlwithoutanybreakopportunity"),
    ])
    popup = env.storage_page()
    popup.set_viewport_size({"width": 800, "height": 600})
    popup.reload()
    popup.locator("#purge-open-button").click()
    popup.wait_for_timeout(200)
    assert popup.locator(".zombie").count() == 2
    # ページが求める幅 = html の幅 + 左右の余白（html に固定幅を指定している）
    preferred = popup.evaluate("""() => {
      const de = document.documentElement, cs = getComputedStyle(de);
      return Math.ceil(de.getBoundingClientRect().width + parseFloat(cs.marginLeft) + parseFloat(cs.marginRight));
    }""")
    popup.set_viewport_size({"width": preferred, "height": 600})
    popup.wait_for_timeout(200)
    overflow = popup.evaluate("""() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
      right: Math.max(...[...document.querySelectorAll('.zombie .options')].map(e => e.getBoundingClientRect().right)),
    })""")
    assert preferred <= 430, overflow
    assert overflow["scrollWidth"] <= overflow["clientWidth"], overflow
    assert overflow["right"] <= overflow["clientWidth"], overflow


type Test = Callable[[Env], None]

TESTS: dict[Screen, list[Test]] = {
    "new": [
        test_no_reload_and_buttons,
        test_hide_button_blocks,
        test_hide_button_following_cancel,
        test_hide_button_following_confirm,
        test_hide_button_does_not_open_post,
        test_hidden_post_leaves_no_gap,
        test_hide_in_long_list,
        test_purge_selects_spam,
        test_purge_blocks_if_not_blocked,
        test_all_purge,
        test_all_purge_without_spam_option,
        test_all_purge_retries_until_accepted,
        test_all_purge_retries_every_limit,
        test_all_purge_retries_when_not_answered,
        test_all_purge_outlasts_long_limit,
        test_all_purge_outlasts_unknown_failure,
        test_all_purge_stops_while_waiting,
        test_restart_uses_working_tab,
        test_hide_during_all_purge,
        test_all_purge_goes_past_failing_person,
        test_all_purge_goes_past_refused_person,
        test_all_purge_revives_refused_page,
        test_all_purge_resumes_after_extension_update,
        test_all_purge_resumes_after_login,
        test_all_purge_resumes_after_unlock,
        test_finished_tab_does_not_restart,
        test_all_purge_stop_flag,
        test_reload_on_load_error,
        test_all_purge_renamed,
        test_purge_edited_post,
        test_purge_rebuilt_post,
        test_trash_rebuilt_post,
        test_trash_rebuilt_after_unblock,
        test_trash_unblocks_renamed,
        test_handle_like_menu_words,
        test_display_name_like_handle,
        test_other_tombstones_are_not_target,
        test_all_purge_unavailable_in_thread,
        test_all_purge_skips_unknown,
        test_all_purge_many_unknown,
        test_hidden_tab_keeps_zombie,
        test_blank_page_keeps_zombie,
        test_reload_waits_longer,
        test_block_does_not_flash,
        test_double_click_hide_button,
        test_click_through_hidden_overlay,
        test_hide_two_posts_quickly,
        test_hide_in_a_row,
        test_hide_in_a_row_on_slow_computer,
        test_hide_in_a_row_ignores_other_content,
        test_hide_in_a_row_does_not_answer_confirm,
        test_menu_closes_while_pressing,
        test_press_moved_away,
        test_page_shifts_while_pressing,
        test_open_post_right_after_hide,
        test_scroll_right_after_hide,
        test_failure_message_disappears,
        test_hide_after_extension_update,
        test_hide_reply_keeps_focus,
        test_hide_on_large_page,
        test_hide_with_slow_storage,
        test_hide_in_two_tabs,
        test_popup_trash_removes_then_unblocks,
        test_trash_does_not_block_unblocked_user,
        test_trash_retries_until_accepted,
        test_popup_clear_all,
        test_popup_escapes_html,
        test_popup_fits_long_names,
    ],
    "old": [
        test_hide_button_blocks,
        test_hide_button_following_cancel,
        test_hide_button_following_confirm,
        test_purge_selects_spam,
        test_purge_blocks_if_not_blocked,
        test_all_purge_retries_until_accepted,
        test_all_purge_retries_every_limit,
        test_all_purge_retries_when_not_answered,
        test_all_purge_outlasts_long_limit,
        test_all_purge_goes_past_failing_person,
        test_all_purge_goes_past_refused_person,
        test_all_purge_revives_refused_page,
        test_all_purge_resumes_after_login,
        test_all_purge_resumes_after_unlock,
        test_finished_tab_does_not_restart,
        test_all_purge_renamed,
        test_purge_edited_post,
        test_trash_unblocks_renamed,
        test_handle_like_menu_words,
        test_display_name_like_handle,
        test_other_tombstones_are_not_target,
        test_all_purge_unavailable_in_thread,
        test_all_purge_skips_unknown,
        test_hidden_tab_keeps_zombie,
        test_block_does_not_flash,
        test_double_click_hide_button,
        test_click_through_hidden_overlay,
        test_hide_two_posts_quickly,
        test_hide_in_a_row,
        test_hide_in_a_row_on_slow_computer,
        test_hide_in_a_row_ignores_other_content,
        test_hide_in_a_row_does_not_answer_confirm,
        test_menu_closes_while_pressing,
        test_press_moved_away,
        test_page_shifts_while_pressing,
        test_open_post_right_after_hide,
        test_scroll_right_after_hide,
        test_failure_message_disappears,
        test_hide_reply_keeps_focus,
        test_hide_on_large_page,
        test_hide_with_slow_storage,
        test_hide_in_two_tabs,
        test_popup_trash_removes_then_unblocks,
        test_trash_does_not_block_unblocked_user,
        test_trash_retries_until_accepted,
    ],
}
# X の画面に関係しないか、本物の新UIでは再現できないか、時間がかかりすぎるもの
MOCK_ONLY: tuple[Test, ...] = (
    test_hide_in_a_row_ignores_other_content,
    test_menu_closes_while_pressing,
    test_hide_after_extension_update,
    test_all_purge_outlasts_long_limit,
    test_all_purge_outlasts_unknown_failure,
    test_all_purge_many_unknown,
    test_all_purge_resumes_after_extension_update,
    test_popup_clear_all,
    test_popup_escapes_html,
    test_popup_fits_long_names,
)
TESTS["real"] = [test for test in TESTS["new"] if test not in MOCK_ONLY]


def modified_dists(work_dir: Path, is_real: bool) -> dict[Test, Path]:
    """拡張機能に手を加えたコピーで動かすテスト"""
    # やり直すまでの間隔は2分まで延びるので縮める。本物の新UIは表示に数秒かかるので、画面を待つ時間は変えない
    parts = ("background",) if is_real else ("content", "background")
    fast = shorten_countdown(speed_up(DIST_DIR, work_dir / "sped-up", parts), work_dir / "fast")
    # ヘッドレスのブラウザではタブが背面にならないので、背面にあるように見せる
    hidden = prepend_script(fast, work_dir / "hidden", """Object.defineProperty(document, "visibilityState", {
  get: () => sessionStorage.getItem("zh-test-visible") ? "visible" : "hidden",
});""")
    # 見張り役だけを速くする
    quick_watch = speed_up(DIST_DIR, work_dir / "quick-watch", ("background",))
    slow_storage = prepend_script(DIST_DIR, work_dir / "slow-storage", """{
  const get = chrome.storage.local.get.bind(chrome.storage.local);
  chrome.storage.local.get = async (...args) => {
    const result = await get(...args);
    await new Promise((resolve) => setTimeout(resolve, 300));
    return result;
  };
}""")
    return {
        test_all_purge_without_spam_option: fast,
        test_all_purge_retries_until_accepted: fast,
        test_all_purge_retries_every_limit: fast,
        test_all_purge_outlasts_long_limit: fast,
        test_all_purge_outlasts_unknown_failure: fast,
        test_all_purge_goes_past_failing_person: fast,
        test_all_purge_goes_past_refused_person: fast,
        test_hide_during_all_purge: slow_storage,
        test_all_purge_revives_refused_page: fast,
        test_all_purge_many_unknown: fast,
        test_all_purge_resumes_after_extension_update: quick_watch,
        test_trash_retries_until_accepted: fast,
        test_hidden_tab_keeps_zombie: hidden,
        test_hide_with_slow_storage: slow_storage,
    }


def save_failure(env: Env, log: Path) -> None:
    """失敗したテストの記録と、最後の画面を残す"""
    pages = [p for p in env.ctx.pages if p.url.startswith("https://")]
    notes = [f"{p.url}: {notification(p)}" for p in pages]
    log.write_text("\n".join([*env.logs, "--- notifications", *notes,
                              "--- events", json.dumps(env.mock.events, ensure_ascii=False),
                              "--- loads", *env.mock.page_loads]))
    for page in pages[-1:]:
        try:
            page.screenshot(path=log.with_suffix(".png"), timeout=5000)
        except PlaywrightError as error:
            print(f"{log.stem}: 画面を保存できませんでした: {error}", flush=True)


def run_test(screen: Screen, index: int, dist: Path, web: XWeb | None) -> tuple[bool, str]:
    """1つのテストを専用のブラウザで実行し、成否と表示する内容を返す"""
    test = TESTS[screen][index]
    name = f"{screen}/{test.__name__}"
    started = time.time()
    with open_env("old" if screen == "old" else "new", dist, web) as env:
        try:
            test(env)
            return True, f"PASS {name} ({time.time() - started:.0f}s)"
        except Exception:
            error = traceback.format_exc()
            log = OUT_DIR / f"e2e-{screen}-{test.__name__}.log"
            save_failure(env, log)
            return False, f"FAIL {name}\n{error}  log: {log}"


def prepare_new_version(web: XWeb) -> None:
    """初めて使う版なら、ポストが表示されることを確かめ、一通り操作して使うファイルを取得しておく。

    先に取得しないと、並列に動くテストが取得を待って時間切れになる。
    """
    if web.is_ready:
        return
    print("初めて使う版なので、X のファイルを取得しています...", flush=True)
    zs = users("zombie1", "zombie2")
    with open_env("new", web=web) as env:
        for u in zs:
            env.mock.add(u)
        page = env.new_page()
        for url in ("https://x.com/home", registered_url(zs[0])):
            page.goto(url)
            try:
                page.locator("article").first.wait_for(timeout=30000)
            except PlaywrightError:
                screenshot = OUT_DIR / "real-ui-broken.png"
                page.screenshot(path=screenshot)
                sys.exit(f"{url} にポストが表示されません（{screenshot}）。"
                         "X が求める応答の形が変わったようです。tools/x_api.py を見直してください")
        try:
            env.set_zombies(zs[:1])
            page.goto(f"{registered_url(zs[0])}?purge-zombie=%40zombie1")
            wait_until(lambda: env.zombie_ids() == [], 60, "ポストのページで通報・ブロックする")
            page.goto("https://x.com/home")
            page.locator("img.hide-button").first.click()
            wait_until(lambda: env.mock.user("zombie2").blocked, 30, "ホームでブロックする")
        except (AssertionError, PlaywrightError) as error:
            # 拡張機能がこの版で動かなくなっていても、どこまで動くかを調べられるように続ける
            print(f"拡張機能の操作が途中で止まりました。テストは続けます: {error}", flush=True)
            return
    web.mark_ready()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("pattern", nargs="?", default="", help="名前に含まれる文字列")
    parser.add_argument("-j", "--jobs", type=int, default=max(1, (os.cpu_count() or 2) * 2 // 3), help="同時に動かすブラウザの数")
    parser.add_argument("--real", action="store_true", help="模擬ページの代わりに、X が公開している新UIのプログラムで動かす")
    parser.add_argument("--x-version", help="--real で使う新UIの版（tools/out/x-web/ にあるもの）。省くと、いま配信されている版")
    args = parser.parse_args()

    build_extension()
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    web = open_x_web(args.x_version) if args.real else None
    screens: tuple[Screen, ...] = ("real",) if web else ("new", "old")
    if web:
        print(f"新UIの版: {web.version}", flush=True)
        prepare_new_version(web)
    selected: list[tuple[Screen, int]] = [
        (screen, i) for screen in screens for i, test in enumerate(TESTS[screen])
        if args.pattern in f"{screen}/{test.__name__}"
    ]
    with tempfile.TemporaryDirectory(prefix="zh-e2e-") as tmp, ProcessPoolExecutor(args.jobs) as pool:
        dists = modified_dists(Path(tmp), is_real=web is not None)
        futures = [pool.submit(run_test, screen, i, dists.get(TESTS[screen][i], DIST_DIR), web) for screen, i in selected]
        results: list[tuple[bool, str]] = []
        for future in as_completed(futures):
            results.append(future.result())
            print(results[-1][1], flush=True)
    failed = sum(not ok for ok, _ in results)
    print(f"\n{len(results) - failed} passed, {failed} failed")
    sys.exit(1 if failed or not results else 0)


if __name__ == "__main__":
    main()
