"""E2E テスト用の模擬 X。

実際の X に通報・ブロックを送らずに拡張機能の動作を確かめるため、x.com へのリクエストをすべてこのページに差し替える。
新UI（2026年11月以降の作り直し版）と旧UI（data-testid のある版）の DOM を、拡張機能が使う部分だけ再現する。
新UIの動きは、X が公開している新UIのプログラムを手元で動かして確かめたもの（2026-12-25 時点）に合わせている。
X が変わったかどうかは、同じテストを本物の新UIで動かす `e2e.py --real` で分かる。違いが見つかったら、ここにも反映する。
特に次の動きは、拡張機能が動かなくなる原因になったので変えないこと。
- メニューは mousedown で開き、ボタンを離す（pointerup が届く）まで項目へのクリックを無視する
- メニューを開いている間は、画面全体を透明な背景が覆い、項目以外の場所を押すとメニューが閉じる（旧UIも同じ）
- ページを開いて最初の1回は、空のメニューが先に出て、項目が後から入る
- 一覧は行の高さを測って並べ、高さが 0 になった行は測り直さない（隠しただけでは隙間が残る）
- ブロックした人のポストは、一覧では行の中身が消え、ポストのページの返信では文言に置き換わる（本体のポストは残る）
- 報告の「次へ」を押すと、応答が来るまで選択肢が消える（旧UIも同じ）
- 報告が受け付けられないと、選択肢が消えて「エラー」と「OK」だけになる
  （旧UIは、報告画面を開くときは「エラー」の画面が上に重なり、「次へ」を押したときは何も言わずに同じ選択肢へ戻る）
- 報告画面を開いている間は URL が変わり、閉じるときに history.back() で戻る。始まっていたページの移動は取り消される（旧UIも同じ）
- ブロックが受け付けられなくても、画面はできたときと同じように進み、画面の端に出る知らせの文言だけが違う（旧UIも同じ）
- 旧UIは、ポストのページで本体の人をブロックするとホームへ移る。また、本体のポストのボタンは、ポストより少し遅れて付く
- アカウントがロックされると、どのページを開いても /account/access へ移される（旧UIも同じ）
- 処理が遅いと、対象のポストだけを先に表示し、会話全体の用意ができると作り直す（rebuild）
- メニューや確認画面を開いている間は、body に overflow: hidden を付けてスクロールを止める（スクロールバーも消える）
- 確認画面で「ブロック」を押すと、サーバーの応答を待たずに、フェードアウトもせずに閉じる（旧UIも同じ）
- 確認画面を閉じると、メニューを開く前にフォーカスがあった要素（ポストのページでは本体のポスト）へフォーカスを戻す
- 一覧のポストのボタンやリンク以外の場所を押すと、再読み込みせずにそのポストのページへ移る（旧UIも同じ）
"""
import html
import json
import re
import time
from dataclasses import dataclass, field, replace
from typing import Literal
from urllib.parse import urlparse

Mode = Literal["new", "old"]
# ページを読み込んだ結果。error: ポストの代わりにエラーの文言が出る、stalled: 応答がなく、読み込み中のまま、
# blank: 空のページ、refused: 中身のない 429。タブはブラウザのエラー画面になり、拡張機能は動けない
PageLoad = Literal["ok", "error", "stalled", "blank", "refused"]
Account = Literal["ok", "loggedOut", "locked"]

DEFAULT_REASONS = [
    "子どもの安全 未成年者の性的搾取",
    "ヘイト 侮辱的な表現",
    "不正利用・嫌がらせ",
    "暴力的な発言",
    "なりすまし",
    "スパム 詐欺、悪質なリンク、偽のエンゲージメント",
    "プライバシー",
]


@dataclass
class MockUser:
    handle: str
    name: str
    status_id: str
    text: str = "ゾンビのポスト"
    blocked: bool = False
    following: bool = False
    unavailable: bool = False
    # 表示できないときの文言（凍結・非公開など）。同じスレッドの他のポストと並べて、ポストの位置に表示する
    tombstone: str | None = None
    # ID を変更する前の名前。以前の URL を開いても、いまの ID で同じポストが表示される
    old_handle: str | None = None
    # 編集されたポスト。本体の時刻のリンクが編集履歴（/status/{番号}/history）になる
    edited: bool = False
    # この人のポストのページを読み込んだ結果。ok でなければ、いつも失敗する
    page_load: PageLoad = "ok"
    # 模擬ページだけ: 「リポストしました」の見出しが付き、ポストのボタンがその分だけ下にずれる
    reposted: bool = False
    # 模擬ページだけ: メニューを開くボタンがなく、非表示ボタンも付かない（一覧に挟まる、ポストではないものの再現）
    menuless: bool = False

    @property
    def registered_handle(self) -> str:
        return self.old_handle or self.handle

    @property
    def status_path(self) -> str:
        return f"/{self.handle}/status/{self.status_id}"

    @property
    def time_link(self) -> str:
        return f"{self.status_path}/history" if self.edited else self.status_path


# 自分がブロックした人の返信は、本体のポスト以外ではこの文言に置き換わる
BLOCKED_REPLY = "このポストは表示できません。"

REPOSTED = '<div class="reposted">フォロー中の人さんがリポストしました</div>'

BLANK_PAGE = "<!DOCTYPE html><html><head></head><body></body></html>"
LOCKED_PATH = "/account/access"
LOAD_ERROR: dict[Mode, str] = {
    "new": "<h2>問題が発生しました</h2><p>再読み込みしてみてください。問題が解決しない場合は、しばらくしてからやりなおしてください。</p><button>更新</button>",
    "old": "問題が発生しました。再読み込みしてください。",
}
LOADING: dict[Mode, str] = {
    "new": '<h2>ポスト</h2><div role="status" aria-label="ポストを読み込み中"></div>',
    "old": '<h2>ポスト</h2><div role="progressbar" aria-label="タイムラインを読み込み中">…</div>',
}
NOT_FOUND: dict[Mode, str] = {
    "new": '<p>このページは存在しません。他のページを検索してみましょう。</p><a href="/search">検索</a>',
    "old": "このポストは存在しません",
}

# ゾンビが返信している元のポスト。本文の文言を、ページの状態と取り違えないことも確かめる
THREAD_ROOT = MockUser(
    "viral_poster", "元のポストの人", "1",
    text="問題が発生しました。このポストは存在しません。アカウントは凍結されています。",
)


@dataclass
class MockX:
    mode: Mode
    users: dict[str, MockUser] = field(default_factory=dict[str, MockUser])
    # users の全員が返信している元のポスト
    root: MockUser = field(default_factory=lambda: replace(THREAD_ROOT))
    reasons: list[str] = field(default_factory=lambda: list(DEFAULT_REASONS))
    # アクセス制限の再現。それぞれ、報告の「次へ」・報告画面を開くこと・ブロックの操作を断る回数
    rate_limits: int = 0
    open_limits: int = 0
    block_limits: int = 0
    # この先のページの読み込みの結果。なくなったら ok に戻る
    next_loads: list[PageLoad] = field(default_factory=list[PageLoad])
    account: Account = "ok"
    # 模擬ページだけ: ボタンを押してもメニューが開かない
    is_menu_broken: bool = False
    # 模擬ページだけ: 本体のポストを、返信より遅らせて表示する時間
    focal_delay_ms: int = 0
    # 新UI: 本体のポストだけを先に表示し、メニューを開いている間か、ブロックを解除した直後に全体を作り直す
    rebuild: Literal["menuOpened", "unblocked"] | None = None
    # 模擬ページの新UI: ページを開いて最初にメニューを開いたとき、項目が入るまでの時間
    menu_load_ms: int = 200
    # 模擬ページの旧UI: 本体のポストが表示されてから、メニューを開くボタンが付くまでの時間
    button_delay_ms: int = 100
    # 模擬ページだけ: 確認画面が出てから、ボタンが使えるようになるまでの時間（処理が遅いときの再現）
    confirm_delay_ms: int = 0
    # スレッドに並べる他の人の数
    thread_size: int = 20
    events: list[dict[str, object]] = field(default_factory=list[dict[str, object]])
    # 最後に開いたページの結果
    page_load: PageLoad = "ok"
    page_loads: list[str] = field(default_factory=list[str])
    load_times: list[float] = field(default_factory=list[float])

    def add(self, user: MockUser) -> None:
        self.users[user.handle.lower()] = user

    @property
    def everyone(self) -> list[MockUser]:
        return [*self.users.values(), self.root]

    def user(self, handle: str) -> MockUser:
        name = handle.lstrip("@").lower()
        return next(u for u in self.everyone if u.handle.lower() == name)

    def events_of(self, kind: str) -> list[dict[str, object]]:
        return [e for e in self.events if e["type"] == kind]

    def find_post(self, status_id: str) -> MockUser | None:
        """実際の X と同じく、URL のユーザーIDが違ってもポスト番号で見つける"""
        return next((u for u in self.everyone if u.status_id == status_id), None)

    def listed_users(self) -> list[MockUser]:
        """ポストの一覧に並べる人"""
        return [u for u in self.users.values() if not u.unavailable and u.tombstone is None]

    def thread_of(self, user: MockUser) -> list[MockUser]:
        """user のポストを開いたとき、下に並べる他の人"""
        listed = self.listed_users()
        if user is self.root:
            return listed[:self.thread_size]
        order = list(self.users.values())
        start = order.index(user) + 1
        return [u for u in order[start:] + order[:start - 1] if u in listed][:self.thread_size]

    # ---- リクエスト処理 ----

    def record(self, event: dict[str, object]) -> None:
        """操作を記録し、状態に反映する"""
        self.events.append(event)
        if event["type"] == "block":
            self.user(str(event["user"])).blocked = bool(event["blocked"])
        elif event["type"] == "rateLimited":
            self.rate_limits = max(0, self.rate_limits - 1)
        elif event["type"] == "openLimited":
            self.open_limits = max(0, self.open_limits - 1)
        elif event["type"] == "blockLimited":
            self.block_limits = max(0, self.block_limits - 1)

    def start_page_load(self, url: str) -> PageLoad:
        """ページを開いたことを記録し、どんな結果にするかを決める"""
        self.page_loads.append(url)
        self.load_times.append(time.monotonic())
        opened = re.search(r"/status/(\d+)", urlparse(url).path)
        post = self.find_post(opened[1]) if opened else None
        if post is not None and post.page_load != "ok":
            self.page_load = post.page_load
        else:
            self.page_load = self.next_loads.pop(0) if self.next_loads else "ok"
        return self.page_load

    def render(self, url: str) -> str:
        """ページの HTML。断るときは空"""
        page_load = self.start_page_load(url)
        if page_load == "refused":
            return ""
        if page_load == "blank":
            return BLANK_PAGE
        if page_load == "error":
            return self._page(f"<main><div>{LOAD_ERROR[self.mode]}</div></main>", None)
        if page_load == "stalled":
            return self._page(self._main(LOADING[self.mode]), None)
        path = urlparse(url).path
        if path == LOCKED_PATH:
            return self._page("<main>アカウントがロックされています</main>", None)
        if self.account == "locked":
            return self._page(f"<main></main><script>setTimeout(() => location.href = '{LOCKED_PATH}', 300)</script>", None)
        parts = path.strip("/").split("/")
        if len(parts) == 3 and parts[1] == "status":
            user = self.find_post(parts[2])
            if user is None or user.unavailable:
                return self._page(f"<main><div>{NOT_FOUND[self.mode]}</div></main>", None)
            return self._status_page(user)
        listed = self.listed_users()
        return self._page(self._main(self._list(listed)), None, listed)

    def _status_page(self, user: MockUser) -> str:
        parents, others = [] if user is self.root else [self.root], self.thread_of(user)
        focal = self._tombstone(user.tombstone) if user.tombstone else self._focal(user)
        if self.focal_delay_ms:
            focal = f'<template id="late-focal">{focal}</template>'
        replies = self._list(others, hide_blocked=True)
        content = f'{self._list(parents)}<section tabindex="-1">{focal}</section>{replies}'
        if self.mode == "new" and self.rebuild:
            content = f'<section tabindex="-1">{focal}</section><template id="conversation">{content}</template>'
        return self._page(self._main(content), user, [*parents, user, *others])

    # ---- HTML ----

    def _main(self, content: str) -> str:
        if self.mode == "new":
            return f"<main>{content}</main>"
        # 右側の列の文言を、ページの状態と取り違えないことも確かめる
        trends = '<div data-testid="sidebarColumn">トレンド「このアカウントは存在しません」</div>'
        return f'<main><div data-testid="primaryColumn">{content}</div>{trends}</main>'

    def _page(self, body: str, focal: MockUser | None, shown: list[MockUser] | None = None) -> str:
        renamed = focal is not None and focal.old_handle is not None
        state = {
            "mode": self.mode,
            "users": {u.handle.lower(): vars(u) for u in shown or []},
            "focal": focal.handle if focal else None,
            "canonicalPath": focal.status_path if focal and renamed else None,
            "blockedReply": self._tombstone(BLOCKED_REPLY) if focal else None,
            "focalDelayMs": self.focal_delay_ms,
            "rebuild": self.rebuild,
            "menuLoadMs": self.menu_load_ms,
            "buttonDelayMs": self.button_delay_ms,
            "confirmDelayMs": self.confirm_delay_ms,
            "reasons": self.reasons,
            "rateLimits": self.rate_limits,
            "openLimits": self.open_limits,
            "blockLimits": self.block_limits,
            "isLoggedIn": self.account == "ok",
            "isMenuBroken": self.is_menu_broken,
        }
        return f"""<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><title>mock x</title>
<style>body{{font:15px sans-serif;margin:0}} main{{width:600px;margin:auto}}
[role=menu],[role=dialog],[role=alertdialog]{{position:fixed;top:80px;left:50%;background:#fff;border:1px solid #ccc;padding:8px;z-index:10}}
[role=menuitem],[role=radio],button{{display:block;padding:4px;cursor:pointer}}
[data-testid=toast],section[aria-live]{{position:fixed;bottom:0;pointer-events:none}}
.shade{{position:fixed;inset:0;background:rgba(0,0,0,.4);transition:opacity .15s}} [data-closing] .shade{{opacity:0}}
main ul{{position:relative;list-style:none;margin:0;padding:0}} main li{{position:absolute;top:0;left:0;width:100%}}
.menu-backdrop{{position:fixed;inset:0}} .reposted{{height:20px}}
.post-head{{display:flex;justify-content:space-between}} .menu-wrap{{display:flex;align-items:center;gap:4px}}</style></head>
<body>{body}<div id="layers"><div></div></div><script type="application/json" id="mock-state">{json.dumps(state, ensure_ascii=False).replace("</", "<\\/")}</script>
<script>{MOCK_JS}</script></body></html>"""

    def _list(self, users: list[MockUser], hide_blocked: bool = False) -> str:
        def item(u: MockUser) -> str:
            if hide_blocked and u.blocked:
                return self._tombstone(BLOCKED_REPLY)
            return self._new_post(u, focal=False) if self.mode == "new" else self._old_post(u)

        if self.mode == "new":
            items = "".join(f'<li data-index="{i}"><div><div>{item(u)}</div></div></li>' for i, u in enumerate(users))
            return f'<div><ul>{items}</ul></div>'
        cells = "".join(f'<div data-testid="cellInnerDiv">{item(u)}</div>' for u in users)
        return f'<div aria-label="ホームタイムライン">{cells}</div>'

    def _tombstone(self, text: str) -> str:
        if self.mode == "new":
            return f'<div class="tombstone"><div>{html.escape(text)}</div></div>'
        # 旧UIはポストと同じ article で囲む
        return f'<article role="article" tabindex="-1"><span>{html.escape(text)}</span> <a href="https://help.x.com/">詳細はこちら</a></article>'

    def _focal(self, user: MockUser) -> str:
        return self._new_post(user, focal=True) if self.mode == "new" else \
            f'<div data-testid="cellInnerDiv">{self._old_post(user)}</div>'

    @staticmethod
    def _new_post(u: MockUser, focal: bool) -> str:
        pid = f"p-{u.handle}"
        time_link = u.time_link if focal else u.status_path
        inner = f"""<article{'' if focal else ' role="none"'} class="post">
  {REPOSTED if u.reposted else ''}<div class="post-head">
    <div id="{pid}-author">
      <div data-post-avatar="true"><a href="/{u.handle}" tabindex="-1"><img alt="@{u.handle}" width="20" height="20"></a></div>
      <span><a href="/{u.handle}"><div dir="auto">{html.escape(u.name)}</div></a></span>
      <span><a href="/{u.handle}" tabindex="-1"><span dir="ltr">@{u.handle}</span></a></span>
      <a id="{pid}-time" href="{time_link}">12月16日</a>
    </div>
    <div class="menu-wrap">{'' if u.menuless else f'<button data-slot="xds-menu-trigger" aria-haspopup="menu" aria-expanded="false" aria-label="もっと見る" type="button" data-mock-user="{u.handle}">…</button>'}</div>
  </div>
  <div dir="auto" lang="ja"><span id="{pid}-text">{html.escape(u.text)}</span></div>
  <div role="group" aria-label="0件の返信"><div data-engagement-action="retweet"><button aria-haspopup="menu" data-slot="xds-menu-trigger" aria-label="0件のリポスト。リポストする">0</button></div></div>
</article>"""
        if focal:
            return inner
        return f'<div role="article" tabindex="0" data-href="{u.status_path}"><a href="{u.status_path}" aria-hidden="true" tabindex="-1"></a>{inner}</div>'

    @staticmethod
    def _old_post(u: MockUser) -> str:
        return f"""<article data-testid="tweet" role="article" tabindex="0">
  {REPOSTED if u.reposted else ''}<div class="post-head">
    <div data-testid="User-Name">
      <div><a href="/{u.handle}" role="link"><div><span>{html.escape(u.name)}</span></div></a></div>
      <div><a href="/{u.handle}" role="link" tabindex="-1"><div dir="ltr"><span>@{u.handle}</span></div></a>
      <a href="{u.time_link}"><time datetime="2026-12-16T00:00:00.000Z">12月16日</time></a></div>
    </div>
    <div><div class="menu-wrap">{'' if u.menuless else f'<button data-testid="caret" aria-haspopup="menu" aria-label="もっと見る" data-mock-user="{u.handle}">…</button>'}</div></div>
  </div>
  <div data-testid="tweetText" lang="ja" dir="auto">{html.escape(u.text)}</div>
  <div role="group"><button data-testid="retweet">0</button></div>
</article>"""


MOCK_JS = r"""
(() => {
  const S = JSON.parse(document.getElementById('mock-state').textContent);
  const isNew = S.mode === 'new';
  const send = (type, data) => fetch('/__mock/event', { method: 'POST', body: JSON.stringify({ type, ...data }), keepalive: true });
  const el = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; };
  let menu = null, menuButton = null, focusedBeforeMenu = null;
  // ログインしていないと、ポストは見えても操作はできない
  if (!S.isLoggedIn) document.querySelectorAll('[data-mock-user]').forEach((button) => button.remove());
  const lockScroll = (locked) => { if (isNew) document.body.style.overflow = locked ? 'hidden' : ''; };

  // 実際の X は、ID が変わっていれば URL を今の ID に書き換える。
  // 旧UIでパラメーターが残るかは未確認なので、消える（拡張機能にとって不利な）動きにしておく
  if (S.canonicalPath && location.pathname !== S.canonicalPath) {
    history.replaceState(null, '', S.canonicalPath + (isNew ? location.search : ''));
  }
  // 新UIの一覧は、行の高さを測って絶対位置に置く。高さが 0 で中身のある行は、測り損ねとみなして無視する
  function layoutRows(list) {
    const rows = [...list.children], heights = new Map();
    const measure = (targets) => {
      for (const row of targets) if (row.offsetHeight > 0 || row.childElementCount === 0) heights.set(row, row.offsetHeight);
      let top = 0;
      for (const row of rows) { row.style.transform = `translateY(${top}px)`; top += heights.get(row) ?? 0; }
      list.style.height = `${top}px`;
    };
    measure(rows);
    const observer = new ResizeObserver((entries) => measure(entries.map((e) => e.target)));
    rows.forEach((row) => observer.observe(row));
  }
  const showLateFocal = () => {
    const late = document.getElementById('late-focal');
    if (late) setTimeout(() => late.replaceWith(late.content), S.focalDelayMs);
  };
  if (isNew) document.querySelectorAll('main ul').forEach(layoutRows);
  if (isNew) document.querySelector('main > section')?.focus();
  // 旧UIは、ポストを表示してから少し遅れて、メニューを開くボタンを付けることがある
  const lateButton = isNew ? null : document.querySelector('section [data-mock-user]');
  if (lateButton) {
    const wrap = lateButton.parentElement;
    lateButton.remove();
    setTimeout(() => wrap.prepend(lateButton), S.buttonDelayMs);
  }
  showLateFocal();
  // 先に出ていたポストは要素ごと入れ替わり、そのメニューも消える
  function rebuild() {
    const conversation = document.getElementById('conversation');
    if (!conversation) return;
    closeMenu();
    document.querySelector('main').replaceChildren(conversation.content);
    document.querySelectorAll('main ul').forEach(layoutRows);
    send('rebuilt', {});
  }

  // 確認画面と、周りを暗くする背景。キャンセルしたときはフェードアウトする
  function openConfirm(inner) {
    const root = el(isNew
      ? `<div data-base-ui-portal><div><div class="shade" data-slot="xds-modal-backdrop"></div></div><div data-slot="xds-modal-viewport"><div data-slot="xds-modal-surface" role="dialog">${inner}</div></div></div>`
      : `<div><div><div class="shade" data-testid="mask"></div><div role="alertdialog"><div data-testid="confirmationSheetDialog">${inner}</div></div></div></div>`);
    (isNew ? document.body : document.getElementById('layers')).appendChild(root);
    lockScroll(true);
    const remove = () => { root.remove(); lockScroll(false); };
    return { root, remove, close: () => { root.toggleAttribute('data-closing', true); setTimeout(remove, 150); } };
  }

  // 操作の結果の知らせ。しばらくすると消える
  function showToast(text) {
    const toast = isNew ? el(`<section aria-live="polite"><ol><li>${text}</li></ol></section>`) : el(`<div><div data-testid="toast" role="alert">${text}</div></div>`);
    (isNew ? document.body : document.getElementById('layers')).appendChild(toast);
    setTimeout(() => toast.remove(), 4000);
  }

  // ブロック・解除をサーバーに送る。受け付けられたら true を返す
  function changeBlock(h, blocked) {
    const isAccepted = S.blockLimits === 0;
    if (isAccepted) user(h).blocked = blocked; else S.blockLimits--;
    const sent = send(isAccepted ? 'block' : 'blockLimited', { user: h, blocked });
    if (!isAccepted) showToast('申し訳ありませんが、制限に達しました。しばらくしてから、再度お試しください。');
    else if (blocked) showToast('ブロックしました。 <button>ブロック解除</button>');
    else if (isNew) showToast('ブロック解除しました。');
    return { isAccepted, sent };
  }

  // 新UIは、ブロックした人のポストを自分で消す。ポストのページの返信は文言に置き換える
  function dropBlockedPost(h) {
    const post = document.querySelector(`[data-href^="/${h}/status/"]`);
    if (S.blockedReply) post?.replaceWith(el(S.blockedReply)); else post?.closest('li').replaceChildren();
  }

  const closeMenu = () => {
    if (menu) lockScroll(false);
    menu?.closest('[data-base-ui-portal], #layers > div').remove();
    menu = null; menuButton?.setAttribute('aria-expanded', 'false'); menuButton = null;
  };
  const user = (h) => S.users[h.toLowerCase()];

  // 新UIのメニューは、ボタンを押してから離すまでと、離した直後のクリックを無視する
  let guard = null;
  if (isNew) document.addEventListener('pointerdown', (e) => {
    if (e.target.closest?.('[role=menuitem]')) { guard = null; return; }
    if (!e.target.closest?.('[data-mock-user]')) return;
    const armed = guard = { released: false, settling: false };
    addEventListener('pointerup', function onUp(up) {
      if (up.pointerId !== e.pointerId) return;
      removeEventListener('pointerup', onUp, true);
      armed.released = armed.settling = true;
      setTimeout(() => { armed.settling = false; }, 0);
    }, true);
  }, true);
  const isAbsorbed = (click) => guard !== null && (!guard.released || guard.settling || click.detail !== 0);

  function menuItems(h, u) {
    const blockText = u.blocked ? `@${h}さんのブロックを解除` : `@${h}さんをブロック`;
    const followText = `@${h}さん${u.following ? 'のフォローを解除' : 'をフォロー'}`;
    // ID を含む項目がブロック・報告より前にも並ぶ
    return isNew
      ? `<div><div>${u.blocked ? '' : `<div role="menuitem" data-act="follow">${followText}</div>
        <div role="menuitem">リストから追加/削除</div>
        <div role="menuitem">@${h}さんをミュート</div>`}
        <div role="menuitem">この会話をミュート</div>
        <div role="menuitem" data-act="block">${blockText}</div>
        <div role="menuitem">ポストアクティビティを表示</div>
        <div role="menuitem">埋め込みポスト</div>
        <div role="menuitem" data-act="report">ポストを報告</div>
        <div role="menuitem">コミュニティノートをリクエスト</div></div></div>`
      : `<div data-testid="Dropdown"><div role="menuitem">興味がない</div>
        <div role="menuitem" data-act="follow">${followText}</div>
        <div role="menuitem">@${h}さんをリストに追加/削除</div>
        <div role="menuitem">@${h}さんをミュート</div>
        <div role="menuitem" data-act="block" data-testid="block">${blockText}</div>
        <div role="menuitem" data-act="report" data-testid="report">ポストを報告</div></div>`;
  }

  // 新UIは、最初にメニューを開いたときに項目の部品を読み込む
  let itemsLoaded = !isNew;
  function openMenu(button) {
    if (S.isMenuBroken) return;
    const h = button.dataset.mockUser, u = user(h);
    closeMenu();
    menuButton = button;
    button.setAttribute('aria-expanded', 'true');
    focusedBeforeMenu = document.activeElement;
    const root = el(isNew
      ? '<div data-base-ui-portal><div role="presentation" data-base-ui-inert class="menu-backdrop"></div><div><div role="menu" data-slot="xds-menu-content"></div></div></div>'
      : '<div><div class="menu-backdrop"></div><div><div role="menu"></div></div></div>');
    const opened = menu = root.querySelector('[role=menu]');
    const fill = () => { itemsLoaded = true; opened.replaceChildren(el(menuItems(h, u))); };
    if (itemsLoaded) fill();
    else { opened.append(el('<div aria-hidden="true">…</div>')); setTimeout(fill, S.menuLoadMs); }
    if (S.rebuild === 'menuOpened') setTimeout(rebuild, 150);
    menu.addEventListener('click', (e) => {
      if (isAbsorbed(e)) return;
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act === 'block') {
        closeMenu();
        // 実際の新UIはブロック解除だけ確認画面を出さずにすぐ実行する（ブロックは確認画面あり）
        if (isNew && u.blocked) {
          changeBlock(h, false);
          if (S.rebuild === 'unblocked') rebuild();
        }
        else openBlockConfirm(h);
      }
      if (act === 'follow') { closeMenu(); send('follow', { user: h }); }
      if (act === 'report') { closeMenu(); openReport(h); }
    });
    (isNew ? document.body : document.getElementById('layers')).appendChild(root);
    lockScroll(true);
    send('menuOpened', { user: h });
  }
  // メニューの外を押すと閉じる。背景が覆っているので、下にあるものは押せない
  document.addEventListener(isNew ? 'pointerdown' : 'click', (e) => { if (e.target.closest?.('.menu-backdrop')) closeMenu(); });

  // 新UI: mousedown で開閉する（Base UI 想定）、旧UI: click で開閉する
  document.addEventListener(isNew ? 'mousedown' : 'click', (e) => {
    const button = e.target.closest?.('[data-mock-user]');
    // 新UIは、一覧のポストのボタンでもリンクでもない場所を押すと、開く準備としてそのポストを読み込む
    if (isNew && e.target.closest?.('[data-href]') && !e.target.closest('button, a, [role=button], [role=link]')) send('preload', {});
    if (!button) return;
    if (menu && menuButton === button) closeMenu(); else openMenu(button);
  });
  document.addEventListener('click', (e) => {
    const post = e.target.closest?.(isNew ? '[data-href]' : 'article[data-testid=tweet]');
    if (!post || e.target.closest('button, a, [role=button]')) return;
    closeMenu();
    history.pushState(null, '', post.querySelector('a[href*="/status/"]').getAttribute('href'));
    document.querySelector('main').replaceChildren(post);
  });
  // 実際の X と同じく、Escape はメニューを閉じ、メニューがなければ一番上の画面を閉じる
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (menu) { closeMenu(); return; }
    const dialogs = document.querySelectorAll('[role="dialog"], [role="alertdialog"]');
    const top = dialogs[dialogs.length - 1];
    if (top) { (top.closest('[data-base-ui-portal], #layers > div') ?? top).remove(); send('dialogClosed', {}); }
  });

  // フォーカスを受け取れない要素なら、その中の最初のリンクに移る
  function returnFocus() {
    const target = focusedBeforeMenu;
    if (!target?.isConnected || target === document.body) return;
    (target.tabIndex >= 0 ? target : target.querySelector('a[href], button'))?.focus({ preventScroll: true });
  }

  function openBlockConfirm(h) {
    const u = user(h), unblocking = u.blocked;
    const label = unblocking ? 'ブロック解除' : 'ブロック';
    const ok = isNew ? `<button type="button">${label}</button>` : `<button data-testid="confirmationSheetConfirm">${label}</button>`;
    const { root, remove, close } = openConfirm(`<p>@${h}さんを${label}しますか？</p>${ok}<button type="button" data-cancel>キャンセル</button>`);
    const okButton = root.querySelector('button');
    if (S.confirmDelayMs > 0) {
      okButton.remove();
      setTimeout(() => root.querySelector('p').after(okButton), S.confirmDelayMs);
    }
    root.addEventListener('click', (e) => {
      if (e.target.closest('[data-cancel]')) { close(); send('blockCanceled', { user: h }); return; }
      if (e.target.tagName === 'BUTTON') {
        remove();
        const { isAccepted, sent } = changeBlock(h, !unblocking);
        if (isNew && !unblocking) { if (isAccepted) dropBlockedPost(h); returnFocus(); }
        // 旧UIは、フォロー中の人をブロックすると再読み込みされる
        if (!isNew && u.following && !unblocking) sent.then(() => location.reload());
        // 旧UIは、本体の人をブロックすると（受け付けられなくても、一度はブロックしたことになるので）ホームへ移る
        if (!isNew && h === S.focal && !(unblocking && isAccepted)) {
          history.pushState(null, '', '/home');
          document.querySelector('[data-testid=primaryColumn]').replaceChildren();
        }
      }
    });
  }

  function openReport(h) {
    // 実際の画面と同じく、最初は何も選ばれておらず「次へ」は押せない
    let selected = null;
    // 新UI: li の中に、文言付きの label と、文言のない role=radio と、見えない input が並ぶ
    const options = S.reasons.map((r, i) => isNew
      ? `<li><label for="c${i}" id="c${i}-label"><span data-slot="xds-list-label"><span>${r}</span></span></label><span role="radio" tabindex="0" aria-checked="false" aria-labelledby="c${i}-label"></span><input type="radio" name="reason" id="c${i}" tabindex="-1" aria-hidden="true" style="position:absolute;opacity:0" data-reason="${r}"></li>`
      : `<div><label><input type="radio" name="reason" data-reason="${r}">${r}</label></div>`).join('');
    const next = isNew ? '<button type="button" data-next disabled>次へ</button>' : '<button data-testid="ChoiceSelectionNextButton" data-next disabled>次へ</button>';
    const group = isNew ? `<div role="radiogroup"><ul>${options}</ul></div>` : `<div role="radiogroup">${options}</div>`;
    const errorText = '<h1>エラー</h1><p>問題が発生しました。しばらくしてからやりなおしてください。</p>';
    const error = `<div><h2>問題を報告</h2><div role="alert">${errorText}</div><button type="button" data-close>OK</button></div>`;
    const dialog = el('<div role="dialog"></div>');
    history.pushState(null, '', '/i/safety/report_story_start');
    const close = () => { addEventListener('popstate', () => dialog.remove(), { once: true }); history.back(); };
    if (S.openLimits > 0) {
      S.openLimits--;
      send('openLimited', { user: h });
      dialog.innerHTML = isNew ? error : `<div role="alertdialog">${errorText}<button type="button" data-close>OK</button></div>`;
    } else {
      dialog.innerHTML = `<h2>${isNew ? '問題を報告' : '何を報告していますか？'}</h2>${group}${next}`;
    }
    function submit(screen) {
      if (S.rateLimits > 0) {
        S.rateLimits--;
        send('rateLimited', { user: h });
        // 旧UIは、同じ選択肢に戻るだけで何も言わない
        dialog.replaceChildren(...(isNew ? [el(error)] : screen));
        return;
      }
      if (!selected.startsWith('スパム')) {
        // スパム以外は追加の質問が出て止まる（レビューで報告された状況）
        dialog.replaceChildren(el('<div><p>詳しく教えてください</p><textarea required></textarea></div>'));
        send('reportStuck', { user: h, reason: selected });
        return;
      }
      const done = isNew ? '<button type="button" data-done>完了</button>' : '<button data-testid="ocfSettingsListNextButton" data-done>完了</button>';
      dialog.replaceChildren(el(`<div><p>ご報告ありがとうございます</p>${done}</div>`));
      send('report', { user: h, reason: selected });
    }
    dialog.addEventListener('click', (e) => {
      const opt = e.target.closest('[data-reason]');
      if (opt) {
        selected = opt.dataset.reason;
        dialog.querySelectorAll('[role=radio]').forEach((r) => r.setAttribute('aria-checked', String(r.nextElementSibling === opt)));
        dialog.querySelector('[data-next]').disabled = false;
        return;
      }
      if (e.target.closest('[data-next]')) {
        const screen = [...dialog.childNodes];
        dialog.replaceChildren(el('<div role="progressbar"></div>'));
        setTimeout(() => submit(screen), 100);
        return;
      }
      if (e.target.closest('[data-close]')) close();
      if (e.target.closest('[data-done]')) send('reportClosed', { user: h }).then(close);
    });
    document.body.appendChild(dialog);
  }
})();
"""
