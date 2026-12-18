"""拡張機能（dist/）を Chromium に読み込み、模擬 X（tools/mock_x.py）で動作を確かめる。

x.com へのリクエストはすべて模擬ページに差し替え、それ以外は遮断するので、実際の X には何も送らない。

    .venv/bin/python tools/e2e.py            # ビルドして全テスト
    .venv/bin/python tools/e2e.py purge      # 名前に purge を含むテストだけ
"""
import json
import sys
import tempfile
import time
import traceback
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass

from common import DIST_DIR, OUT_DIR, build_extension, unpacked_extension_id
from mock_x import MockUser, MockX, Mode
from playwright.sync_api import BrowserContext, Page, Route, sync_playwright

SEPARATOR = "sepalator" * 10
NO_NAME = "noName" * 10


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
        page = next((p for p in self.ctx.pages if p.url == self.popup_url), None)
        if page is None:
            page = self.ctx.new_page()
            page.goto(self.popup_url)
        return page

    def storage_get(self) -> dict[str, object]:
        return self.storage_page().evaluate("() => chrome.storage.local.get(null)")

    def storage_set(self, values: dict[str, object]) -> None:
        self.storage_page().evaluate("(v) => chrome.storage.local.set(v)", values)

    def set_zombies(self, users: list[MockUser]) -> None:
        value = "".join(
            f"@{u.handle}{SEPARATOR}{u.name or NO_NAME}{SEPARATOR}{u.text}{SEPARATOR}"
            f"https://x.com/{u.handle}/status/{u.status_id}{SEPARATOR}"
            for u in users
        )
        self.storage_set({"zombiesKey": value})

    def zombie_ids(self) -> list[str]:
        value = str(self.storage_get().get("zombiesKey") or "")
        return value.split(SEPARATOR)[0:-1:4]

    def new_page(self) -> Page:
        page = self.ctx.new_page()
        page.on("console", lambda m: self.logs.append(f"[{m.type}] {m.text}"))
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


@contextmanager
def open_env(mode: Mode) -> Iterator[Env]:
    mock = MockX(mode)
    logs: list[str] = []
    with sync_playwright() as p, tempfile.TemporaryDirectory(prefix="zh-e2e-") as profile:
        ctx = p.chromium.launch_persistent_context(
            profile,
            channel="chromium",
            headless=True,
            locale="ja-JP",
            viewport={"width": 1280, "height": 900},
            args=[
                f"--disable-extensions-except={DIST_DIR}",
                f"--load-extension={DIST_DIR}",
                # 差し替えを経由しない通信があっても実際の X に届かないよう、名前解決をすべて失敗させる
                "--host-resolver-rules=MAP * ~NOTFOUND",
            ],
        )

        def handle(route: Route) -> None:
            req = route.request
            host = req.url.split("/")[2]
            if req.url.startswith("chrome-extension://"):
                route.continue_()
            elif host not in ("x.com", "twitter.com"):
                route.abort()
            elif "/__mock/event" in req.url:
                mock.handle_event(req.post_data or "{}")
                route.fulfill(status=204)
            else:
                route.fulfill(status=200, content_type="text/html; charset=utf-8", body=mock.render(req.url))

        ctx.route("**/*", handle)
        env = Env(ctx, mock, unpacked_extension_id(DIST_DIR), logs)
        env.storage_page().evaluate("() => chrome.storage.local.clear()")
        _pump[:] = [env.storage_page()]
        try:
            yield env
        finally:
            _pump.clear()
            ctx.close()


def users(*handles: str, **flags: bool) -> list[MockUser]:
    return [MockUser(h, f"ゾンビ{h}", str(1000 + i), **flags) for i, h in enumerate(handles)]


def notification(page: Page) -> str:
    return page.evaluate("() => document.getElementById('zombie-hunter-notification')?.textContent ?? ''")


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
    wait_until(lambda: page.evaluate(
        "() => [...document.querySelectorAll('article')].filter(a => a.offsetParent === null).length") == 1,
        5, "ポストが非表示になる")
    assert not env.mock.user("friend").blocked


def test_hide_button_following_cancel(env: Env) -> None:
    """フォロー中の人は確認画面を出し、キャンセルしたらリストから外す"""
    env.mock.add(MockUser("friend", "友達", "1", following=True))
    page = env.new_page()
    page.goto("https://x.com/home")
    page.locator("img.hide-button").first.click()
    page.get_by_role("alertdialog").get_by_text("キャンセル").click()
    wait_until(lambda: env.zombie_ids() == [], 5, "リストから外れる")
    assert not env.mock.user("friend").blocked
    assert page.locator("article").first.is_visible()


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


def test_all_purge_stops_when_no_spam_option(env: Env) -> None:
    """スパムの選択肢がなければ他の理由で報告せず、リストに残して一括通報を止める"""
    for u in users("zombie2", "zombie3", blocked=True):
        env.mock.add(u)
    env.mock.reasons = [r for r in env.mock.reasons if not r.startswith("スパム")]
    env.set_zombies(users("zombie2", "zombie3"))
    env.storage_set({"allPurgeRunningKey": True})
    page = env.new_page()
    page.goto("https://x.com/home?all-purge=true")
    wait_until(lambda: env.storage_get().get("allPurgeRunningKey") is False, 40, "一括通報が止まる")
    assert env.zombie_ids() == ["@zombie2", "@zombie3"]
    assert not env.mock.events_of("report") and not env.mock.events_of("reportStuck")
    assert "スパム" in notification(page), notification(page)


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
    env.mock.load_errors = 1
    env.set_zombies(users("zombie1"))
    page = env.new_page()
    page.goto("https://x.com/zombie1/status/1000?purge-zombie=%40zombie1")
    wait_until(lambda: env.zombie_ids() == [], 60, "再読み込み後に通報される")
    assert len(env.mock.page_loads) == 2, env.mock.page_loads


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


TESTS: dict[Mode, list[Callable[[Env], None]]] = {
    "new": [
        test_no_reload_and_buttons,
        test_hide_button_blocks,
        test_hide_button_following_cancel,
        test_purge_selects_spam,
        test_purge_blocks_if_not_blocked,
        test_all_purge,
        test_all_purge_stops_when_no_spam_option,
        test_all_purge_stop_flag,
        test_reload_on_load_error,
        test_popup_trash_removes_then_unblocks,
        test_trash_does_not_block_unblocked_user,
        test_popup_clear_all,
        test_popup_escapes_html,
        test_popup_fits_long_names,
    ],
    "old": [
        test_hide_button_blocks,
        test_hide_button_following_cancel,
        test_purge_selects_spam,
        test_purge_blocks_if_not_blocked,
        test_popup_trash_removes_then_unblocks,
        test_trash_does_not_block_unblocked_user,
    ],
}


def main() -> None:
    pattern = sys.argv[1] if len(sys.argv) > 1 else ""
    build_extension()
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    failed: list[str] = []
    for mode, tests in TESTS.items():
        for test in tests:
            name = f"{mode}/{test.__name__}"
            if pattern not in name:
                continue
            started = time.time()
            with open_env(mode) as env:
                try:
                    test(env)
                    print(f"PASS {name} ({time.time() - started:.0f}s)", flush=True)
                except Exception:
                    failed.append(name)
                    print(f"FAIL {name}\n{traceback.format_exc()}", flush=True)
                    log = OUT_DIR / f"e2e-{mode}-{test.__name__}.log"
                    notes = [f"{p.url}: {notification(p)}" for p in env.ctx.pages if p.url.startswith("https://")]
                    log.write_text("\n".join(env.logs + ["--- notifications", *notes,
                                                          "--- events", json.dumps(env.mock.events, ensure_ascii=False),
                                                          "--- loads", *env.mock.page_loads]))
                    print(f"  log: {log}")
    print("\nNG: " + ", ".join(failed) if failed else "\nOK")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
