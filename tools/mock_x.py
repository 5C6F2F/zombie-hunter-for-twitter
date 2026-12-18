"""E2E テスト用の模擬 X。

実際の X に通報・ブロックを送らずに拡張機能の動作を確かめるため、x.com へのリクエストをすべてこのページに差し替える。
新UI（2026年11月以降の作り直し版）と旧UI（data-testid のある版）の DOM を、拡張機能が使う部分だけ再現する。
新UIのメニュー・確認ダイアログ・報告画面は未確認なので推測で作っている（Base UI のメニューは mousedown で開く想定）。
"""
import html
import json
from dataclasses import dataclass, field
from typing import Literal
from urllib.parse import urlparse

Mode = Literal["new", "old"]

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


@dataclass
class MockX:
    mode: Mode
    users: dict[str, MockUser] = field(default_factory=dict)
    reasons: list[str] = field(default_factory=lambda: list(DEFAULT_REASONS))
    rate_limits: int = 0
    load_errors: int = 0
    events: list[dict[str, object]] = field(default_factory=list)
    page_loads: list[str] = field(default_factory=list)

    def add(self, user: MockUser) -> None:
        self.users[user.handle.lower()] = user

    def user(self, handle: str) -> MockUser:
        return self.users[handle.lstrip("@").lower()]

    def events_of(self, kind: str) -> list[dict[str, object]]:
        return [e for e in self.events if e["type"] == kind]

    # ---- リクエスト処理 ----

    def handle_event(self, body: str) -> None:
        event: dict[str, object] = json.loads(body)
        self.events.append(event)
        if event["type"] == "block":
            self.user(str(event["user"])).blocked = bool(event["blocked"])
        elif event["type"] == "rateLimited":
            self.rate_limits = max(0, self.rate_limits - 1)

    def render(self, url: str) -> str:
        self.page_loads.append(url)
        path = urlparse(url).path.rstrip("/")
        if self.load_errors > 0:
            self.load_errors -= 1
            return self._page("<main><div>問題が発生しました。再読み込みしてください。</div></main>", None)
        parts = path.strip("/").split("/")
        if len(parts) == 3 and parts[1] == "status":
            user = self.users.get(parts[0].lower())
            if user is None or user.unavailable:
                return self._page("<main><div>このポストは存在しません</div></main>", None)
            others = [u for u in self.users.values() if u is not user and not u.unavailable]
            body = f"<main><section>{self._focal(user)}</section>{self._list(others)}</main>"
            return self._page(body, user)
        visible = [u for u in self.users.values() if not u.unavailable]
        return self._page(f"<main>{self._list(visible)}</main>", None)

    # ---- HTML ----

    def _page(self, body: str, focal: MockUser | None) -> str:
        state = {
            "mode": self.mode,
            "users": {k: vars(u) for k, u in self.users.items()},
            "reasons": self.reasons,
            "rateLimits": self.rate_limits,
        }
        return f"""<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><title>mock x</title>
<style>body{{font:15px sans-serif;margin:0}} main{{width:600px;margin:auto}}
[role=menu],[role=dialog],[role=alertdialog]{{position:fixed;top:80px;left:50%;background:#fff;border:1px solid #ccc;padding:8px;z-index:10}}
[role=menuitem],[role=radio],button{{display:block;padding:4px;cursor:pointer}}
.post-head{{display:flex;justify-content:space-between}} .menu-wrap{{display:flex;align-items:center;gap:4px}}</style></head>
<body>{body}<script type="application/json" id="mock-state">{json.dumps(state, ensure_ascii=False).replace("</", "<\\/")}</script>
<script>{MOCK_JS}</script></body></html>"""

    def _list(self, users: list[MockUser]) -> str:
        if self.mode == "new":
            items = "".join(f"<li>{self._new_post(u, focal=False)}</li>" for u in users)
            return f'<div><ul style="list-style:none;padding:0">{items}</ul></div>'
        cells = "".join(f'<div data-testid="cellInnerDiv">{self._old_post(u)}</div>' for u in users)
        return f'<div aria-label="ホームタイムライン">{cells}</div>'

    def _focal(self, user: MockUser) -> str:
        return self._new_post(user, focal=True) if self.mode == "new" else \
            f'<div data-testid="cellInnerDiv">{self._old_post(user)}</div>'

    @staticmethod
    def _new_post(u: MockUser, focal: bool) -> str:
        pid = f"p-{u.handle}"
        inner = f"""<article{'' if focal else ' role="none"'} class="post">
  <div class="post-head">
    <div id="{pid}-author">
      <div data-post-avatar="true"><a href="/{u.handle}" tabindex="-1"><img alt="@{u.handle}" width="20" height="20"></a></div>
      <span><a href="/{u.handle}"><div dir="auto">{html.escape(u.name)}</div></a></span>
      <span><a href="/{u.handle}" tabindex="-1"><span dir="ltr">@{u.handle}</span></a></span>
      <a id="{pid}-time" href="/{u.handle}/status/{u.status_id}">12月16日</a>
    </div>
    <div class="menu-wrap"><button data-slot="xds-menu-trigger" aria-haspopup="menu" aria-expanded="false" aria-label="もっと見る" type="button" data-mock-user="{u.handle}">…</button></div>
  </div>
  <div dir="auto" lang="ja"><span id="{pid}-text">{html.escape(u.text)}</span></div>
  <div role="group" aria-label="0件の返信"><div data-engagement-action="retweet"><button aria-haspopup="menu" data-slot="xds-menu-trigger" aria-label="0件のリポスト。リポストする">0</button></div></div>
</article>"""
        if focal:
            return inner
        return f'<div role="article" tabindex="0" data-href="/{u.handle}/status/{u.status_id}"><a href="/{u.handle}/status/{u.status_id}" aria-hidden="true" tabindex="-1"></a>{inner}</div>'

    @staticmethod
    def _old_post(u: MockUser) -> str:
        return f"""<article data-testid="tweet" role="article" tabindex="0">
  <div class="post-head">
    <div data-testid="User-Name">
      <div><a href="/{u.handle}" role="link"><div><span>{html.escape(u.name)}</span></div></a></div>
      <div><a href="/{u.handle}" role="link" tabindex="-1"><div dir="ltr"><span>@{u.handle}</span></div></a>
      <a href="/{u.handle}/status/{u.status_id}"><time datetime="2026-12-16T00:00:00.000Z">12月16日</time></a></div>
    </div>
    <div><div class="menu-wrap"><button data-testid="caret" aria-haspopup="menu" aria-label="もっと見る" data-mock-user="{u.handle}">…</button></div></div>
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
  let menu = null, menuButton = null;

  const closeMenu = () => { menu?.remove(); menu = null; menuButton?.setAttribute('aria-expanded', 'false'); menuButton = null; };
  const user = (h) => S.users[h.toLowerCase()];

  function openMenu(button) {
    const h = button.dataset.mockUser, u = user(h);
    closeMenu();
    menuButton = button;
    button.setAttribute('aria-expanded', 'true');
    const blockText = u.blocked ? `@${h}さんのブロックを解除` : `@${h}さんをブロック`;
    const items = isNew
      ? `<div role="menuitem">興味がない</div>${u.following ? `<div role="menuitem">@${h}さんのフォローを解除</div>` : ''}<div role="menuitem" data-act="block">${blockText}</div><div role="menuitem" data-act="report">ポストを報告</div>`
      : `<div data-testid="Dropdown"><div role="menuitem">興味がない</div>${u.following ? `<div role="menuitem">@${h}さんのフォローを解除</div>` : ''}<div role="menuitem" data-testid="block" data-act="block">${blockText}</div><div role="menuitem" data-testid="report" data-act="report">ポストを報告</div></div>`;
    menu = el(`<div role="menu">${items}</div>`);
    menu.addEventListener('click', (e) => {
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act === 'block') {
        closeMenu();
        // 実際の新UIはブロック解除だけ確認画面を出さずにすぐ実行する（ブロックは確認画面あり）
        if (isNew && u.blocked) { u.blocked = false; send('block', { user: h, blocked: false }); }
        else openBlockConfirm(h);
      }
      if (act === 'report') { closeMenu(); openReport(h); }
    });
    document.body.appendChild(menu);
    send('menuOpened', { user: h });
  }

  // 新UI: mousedown で開閉する（Base UI 想定）、旧UI: click で開閉する
  document.addEventListener(isNew ? 'mousedown' : 'click', (e) => {
    const button = e.target.closest?.('[data-mock-user]');
    if (!button) return;
    if (menu && menuButton === button) closeMenu(); else openMenu(button);
  });
  // 実際の X と同じく、Escape はメニューを閉じ、メニューがなければ一番上の画面を閉じる
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (menu) { closeMenu(); return; }
    const dialogs = document.querySelectorAll('[role="dialog"], [role="alertdialog"]');
    if (dialogs.length) { dialogs[dialogs.length - 1].remove(); send('dialogClosed', {}); }
  });

  function openBlockConfirm(h) {
    const u = user(h), unblocking = u.blocked;
    const label = unblocking ? 'ブロック解除' : 'ブロック';
    const ok = isNew ? `<button type="button">${label}</button>` : `<button data-testid="confirmationSheetConfirm">${label}</button>`;
    const dialog = el(`<div role="alertdialog"><p>@${h}さんを${label}しますか？</p>${ok}<button type="button" data-cancel>キャンセル</button></div>`);
    dialog.addEventListener('click', (e) => {
      if (e.target.closest('[data-cancel]')) { dialog.remove(); send('blockCanceled', { user: h }); return; }
      if (e.target.tagName === 'BUTTON') { u.blocked = !unblocking; dialog.remove(); send('block', { user: h, blocked: !unblocking }); }
    });
    document.body.appendChild(dialog);
  }

  function openReport(h) {
    // 実際の画面と同じく、最初は何も選ばれておらず「次へ」は押せない
    let selected = null;
    // 新UI: 公開されている新UIのコードと同じ構造（li の中に文言付きの label と、文言のない role=radio のボタン）
    const options = S.reasons.map((r, i) => isNew
      ? `<li><label for="c${i}" id="c${i}-label">${r}</label><button type="button" role="radio" id="c${i}" aria-checked="false" aria-labelledby="c${i}-label" data-reason="${r}"></button></li>`
      : `<div><label><input type="radio" name="reason" data-reason="${r}">${r}</label></div>`).join('');
    const next = isNew ? '<button type="button" data-next disabled>次へ</button>' : '<button data-testid="ChoiceSelectionNextButton" data-next disabled>次へ</button>';
    const group = isNew ? `<div role="radiogroup"><ul>${options}</ul></div>` : `<div role="radiogroup">${options}</div>`;
    const dialog = el(`<div role="dialog"><h2>何を報告していますか？</h2>${group}${next}</div>`);
    dialog.addEventListener('click', (e) => {
      const opt = e.target.closest('[data-reason]');
      if (opt) {
        selected = opt.dataset.reason;
        dialog.querySelectorAll('[role=radio]').forEach((r) => r.setAttribute('aria-checked', String(r === opt)));
        dialog.querySelector('[data-next]').disabled = false;
        return;
      }
      if (e.target.closest('[data-next]')) {
        if (S.rateLimits > 0) { S.rateLimits--; send('rateLimited', { user: h }); return; }
        if (!selected.startsWith('スパム')) {
          // スパム以外は追加の質問が出て止まる（レビューで報告された状況）
          dialog.replaceChildren(el('<div><p>詳しく教えてください</p><textarea required></textarea></div>'));
          send('reportStuck', { user: h, reason: selected });
          return;
        }
        const done = isNew ? '<button type="button" data-done>完了</button>' : '<button data-testid="ocfSettingsListNextButton" data-done>完了</button>';
        dialog.replaceChildren(el(`<div><p>ご報告ありがとうございます</p>${done}</div>`));
        send('report', { user: h, reason: selected });
        return;
      }
      if (e.target.closest('[data-done]')) { dialog.remove(); send('reportClosed', { user: h }); }
    });
    document.body.appendChild(dialog);
  }
})();
"""
