"""新UIの実際の HTML に対して、ポストの解析（src/content/post.ts）を確かめる。

X はログアウト中のアクセスに新UIを返すので、ログインせずに確かめられる。
HTML は普通の GET で取得し、X の JavaScript は動かさない（Playwright の JS を無効にして読み込む）。

    .venv/bin/python tools/dom_check.py https://x.com/X https://x.com/X/status/2133310413286822280
"""
import json
import sys
import urllib.request

from common import OUT_DIR, build_probe
from playwright.sync_api import Route, sync_playwright

STATUS_PREFIX = "/status/"


def fetch(url: str) -> str:
    req = urllib.request.Request(url, headers={"Accept-Language": "ja,en;q=0.5"})
    with urllib.request.urlopen(req, timeout=30) as res:
        return res.read().decode("utf-8")


def check_page(page_url: str, html: str, probe_js: str) -> list[str]:
    errors: list[str] = []
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        ctx = browser.new_context(java_script_enabled=False, locale="ja-JP")
        page = ctx.new_page()

        def handle(route: Route) -> None:
            if route.request.url == page_url:
                route.fulfill(status=200, content_type="text/html; charset=utf-8", body=html)
            else:
                route.abort()

        page.route("**/*", handle)
        page.goto(page_url, wait_until="domcontentloaded")
        # ストリーミング描画の差し替え（JS で行われる）の代わりに、待機中の要素を表示し、プレースホルダーを消す
        page.evaluate("""() => {
            for (const el of document.querySelectorAll('div[hidden][id^="S:"]')) {
                const placeholder = document.getElementById(el.id.replace('S:', 'B:'));
                if (placeholder) {
                    placeholder.replaceWith(...el.childNodes);
                    el.remove();
                } else {
                    el.removeAttribute('hidden');
                }
            }
        }""")
        page.evaluate(probe_js)
        results = page.evaluate("() => globalThis.zhProbe()")
        browser.close()

    print(f"\n## {page_url}  posts={len(results)}")
    for r in results:
        print(json.dumps(r, ensure_ascii=False))
        label = r["dataHref"] or r["url"]
        if not r["id"]:
            errors.append(f"{label}: ID を取得できない")
            continue
        if r["fastId"] != r["id"]:
            errors.append(f"{label}: getPostUserId と getPostAuthor の ID が違う")
        if not r["url"] or STATUS_PREFIX not in r["url"]:
            errors.append(f"{label}: URL を取得できない")
        elif r["dataHref"] and not r["url"].endswith(r["dataHref"]):
            errors.append(f"{label}: URL が data-href と違う")
        elif r["url"].split("/")[3].lower() != r["id"][1:].lower():
            errors.append(f"{label}: URL の投稿者と ID が違う")
        if not r["menuButton"]:
            errors.append(f"{label}: メニューボタンが見つからない")
        if r["dataHref"] and r["cell"] != "li":
            errors.append(f"{label}: 非表示にする要素が li ではない ({r['cell']})")
    if not results:
        errors.append(f"{page_url}: ポストが1件も見つからない")
    return errors


def main() -> None:
    urls = sys.argv[1:] or ["https://x.com/X", "https://x.com/X/status/2133310413286822280"]
    probe_js = build_probe("post_probe")["post_probe"]
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    errors: list[str] = []
    for url in urls:
        html = fetch(url)
        if 'data-app-env=' not in html:
            print(f"warning: {url} は新UIの HTML ではないようです")
        errors += check_page(url, html, probe_js)
    print()
    if errors:
        print("NG:")
        for e in errors:
            print("  -", e)
        sys.exit(1)
    print("OK")


if __name__ == "__main__":
    main()
