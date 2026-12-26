"""X が公開している新UIのプログラムを、作り物のデータで手元に開く。拡張機能も読み込むので、手で触って確かめられる。

ブロックや報告を押しても手元で受け止めるので、X には何も送らない（X から公開ファイルを取得するだけ）。
受け止めた操作はこの端末に表示する。ウィンドウを閉じると終わる。

    .venv/bin/python tools/real_ui.py
"""
import argparse

from common import DIST_DIR, build_extension
from e2e import Env, backup_entry, open_env
from mock_x import MockUser
from playwright.sync_api import Error as PlaywrightError
from x_web import open_x_web

ROOT_POST = MockUser("viral_poster", "元のポストの人", "2000000000000000001", text="このポストに返信が並びます")
REPLIES = (
    MockUser("zombie_a", "ゾンビA", "2000000000000000002", text="ゾンビの返信A"),
    MockUser("zombie_b", "ゾンビB", "2000000000000000003", text="ゾンビの返信B"),
    MockUser("friend", "フォロー中の人", "2000000000000000004", text="フォロー中の人の返信", following=True),
    MockUser("zombie_c", "ゾンビC", "2000000000000000005", text="ゾンビの返信C"),
)
# 「通報開始」を試せるよう、はじめからリストに入れておく人
LISTED = (
    MockUser("new_name", "ID を変えた人", "2000000000000000011", blocked=True, old_handle="old_name"),
    MockUser("deleted", "ポストを消した人", "2000000000000000012", blocked=True, unavailable=True),
    MockUser("suspended", "凍結された人", "2000000000000000013", blocked=True,
             tombstone="凍結されたアカウントによるポストです。"),
    MockUser("zombie_d", "ゾンビD", "2000000000000000014", blocked=True),
)


def describe(event: dict[str, object]) -> str | None:
    """端末に表示する文言。操作ではない記録なら None"""
    match event["type"]:
        case "block":
            return f"{'ブロック' if event['blocked'] else 'ブロック解除'}: @{event['user']}"
        case "report":
            return f"報告: @{event['user']}（{event['reason']}）"
        case _:
            return None


def print_operations_until_closed(env: Env) -> None:
    printed = 0
    while env.ctx.pages:
        try:
            env.ctx.pages[0].wait_for_timeout(300)
        except PlaywrightError:
            # 待っていたタブが閉じられた。ほかのタブがあれば続ける
            continue
        for text in filter(None, map(describe, env.mock.events[printed:])):
            print(f"  {text}", flush=True)
        printed = len(env.mock.events)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--x-version", help="新UIの版（tools/out/x-web/ にあるもの）。省くと、いま配信されている版")
    args = parser.parse_args()

    build_extension()
    web = open_x_web(args.x_version)
    with open_env("new", DIST_DIR, web, show=True) as env:
        env.mock.root = ROOT_POST
        for user in (*REPLIES, *LISTED):
            env.mock.add(user)
        env.import_backup([backup_entry(user) for user in LISTED])
        env.storage_page().reload()

        page = env.ctx.pages[0]
        page.goto(f"https://x.com{ROOT_POST.status_path}")
        page.bring_to_front()
        print(f"新UI（版 {web.version}）を開きました。ポストの右上のボタンや、もう1つのタブ（拡張機能のポップアップ）の"
              "「通報開始」を押してみてください。左上のロゴを押すとホームに移ります。\n受け止めた操作:", flush=True)
        print_operations_until_closed(env)


if __name__ == "__main__":
    main()
