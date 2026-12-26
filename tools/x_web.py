"""X が公開している新UIのプログラムを取得し、ログインした状態で手元で動くように書き換える。

取得するのは、ログインせずに x.com を開いたときにブラウザが読み込むのと同じ公開ファイルだけ。
tools/out/x-web/{版}/ に保存して使い回す。X のファイルなので、リポジトリには入れない（tools/out/ は .gitignore にある）。

書き換えるのは次の4か所。関数の名前は X が更新されるたびに変わるので、形から探す。見つからなければ XWebChanged にする。
- ログイン済みとして起動する
- 閲覧者（自分）の情報を渡す X の部品で、画面全体を包む（公開版は未ログイン用なので、使われていない）
- サーバーに求める項目の定義を probes/fill_response_entry.ts に渡す
- 文言を、メニューや報告画面のものも入っているログイン後用に差し替える
"""
import fcntl
import gzip
import os
import re
import urllib.error
import urllib.request
from collections.abc import Generator
from contextlib import contextmanager
from dataclasses import dataclass
from functools import cache
from pathlib import Path

from common import OUT_DIR, build_probe

FILES_URL = "https://abs.twimg.com/x-web/x-web/"
# どのページの HTML も入口は同じなので、1つだけ取得して全ページに使う
PAGE_URL = "https://x.com/X"
SAVE_DIR = OUT_DIR / "x-web"
PAGE_NAME = "page.html"
CONTENT_TYPES = {".js": "text/javascript", ".css": "text/css", ".json": "application/json"}


class XWebChanged(Exception):
    """X のプログラムの作りが変わり、書き換える場所が見つからない"""

    def __init__(self, what: str) -> None:
        super().__init__(f"X の新UIの作りが変わったため、{what}が見つかりません。tools/x_web.py の探し方を見直してください")


@dataclass(frozen=True)
class XWeb:
    """手元に保存した、ある版の新UI"""
    version: str
    # X のプログラムより先に動かすスクリプト
    init_script: str

    @property
    def dir(self) -> Path:
        return SAVE_DIR / self.version

    @property
    def entry(self) -> str:
        return f"entry-client-logged-out-{self.version}.js"

    @property
    def _ready_mark(self) -> Path:
        return self.dir / ".ready"

    @property
    def is_ready(self) -> bool:
        """この版で一通り操作したことがあり、使うファイルを取得してあるか"""
        return self._ready_mark.exists()

    def mark_ready(self) -> None:
        self._ready_mark.touch()


@dataclass(frozen=True)
class XFile:
    body: bytes
    content_type: str


def find(pattern: str, source: str, what: str) -> re.Match[str]:
    found = re.search(pattern, source)
    if found is None:
        raise XWebChanged(what)
    return found


# ---------------- 取得 ----------------

def fetch(url: str) -> bytes:
    request = urllib.request.Request(url, headers={"Accept-Language": "ja", "Accept-Encoding": "gzip"})
    with urllib.request.urlopen(request, timeout=30) as response:
        body: bytes = response.read()
        return gzip.decompress(body) if response.headers.get("Content-Encoding") == "gzip" else body


def save(path: Path, body: bytes) -> None:
    """書きかけのファイルを他のプロセスに読ませないよう、書き終えてから置く"""
    path.parent.mkdir(parents=True, exist_ok=True)
    writing = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    writing.write_bytes(body)
    writing.replace(path)


@contextmanager
def lock(web: XWeb) -> Generator[None]:
    """並列に動くテストが、同じファイルを何度も取得しないようにする"""
    with (web.dir / ".lock").open("w") as file:
        fcntl.flock(file, fcntl.LOCK_EX)
        yield


def saved_versions() -> list[str]:
    """保存してある版。取得したのが新しいものから順に返す"""
    pages = sorted(SAVE_DIR.glob(f"*/{PAGE_NAME}"), key=lambda page: page.stat().st_mtime, reverse=True)
    return [page.parent.name for page in pages]


def fetch_current_version() -> str:
    """いま配信されている版を調べ、入口の HTML を保存する"""
    page = fetch(PAGE_URL).decode("utf-8")
    version = find(r"entry-client-logged-out-(\w+)\.js", page, "入口のファイル名")[1]
    # サーバー側で描画済みの HTML が返るようになると、ほかのページには使えない
    find(r'"isSsrDisabled":true', page, "サーバー側で描画していないことの印")
    file = SAVE_DIR / version / PAGE_NAME
    if not file.exists():
        save(file, page.encode())
    return version


def choose_version(wanted: str | None) -> str:
    saved = saved_versions()
    if wanted is not None:
        if wanted not in saved:
            raise ValueError(f"版 {wanted} は保存されていません。保存してある版: {', '.join(saved) or 'なし'}")
        return wanted
    try:
        return fetch_current_version()
    except urllib.error.URLError as error:
        if not saved:
            raise
        print(f"いまの版を調べられなかったので、保存してある版を使います（{error}）", flush=True)
        return saved[0]


def open_x_web(version: str | None = None) -> XWeb:
    """version を省くと、いま配信されている版。接続できなければ、保存してある中で一番新しい版を使う"""
    script = build_probe("fill_response")["fill_response"]
    return XWeb(choose_version(version), f"(() => {{\n{script}\n}})();")


def read_original(web: XWeb, path: str) -> bytes | None:
    """X のファイルをそのまま返す。保存していなければ取得する。X にもなければ None"""
    # 名前は X のプログラムが決めるので、保存先の外を指すものは受け付けない
    if not re.fullmatch(r"(assets/)?[\w-][\w.-]*", path):
        return None
    file = web.dir / path
    if not file.exists():
        with lock(web):
            if not file.exists():
                try:
                    save(file, fetch(FILES_URL + path))
                except urllib.error.HTTPError as error:
                    if error.code in (403, 404):
                        return None
                    raise
    return file.read_bytes()


def read_source(web: XWeb, path: str) -> str:
    body = read_original(web, path)
    if body is None:
        raise XWebChanged(path)
    return body.decode("utf-8")


# ---------------- 書き換え ----------------

def entry_imports(entry: str) -> list[str]:
    return re.findall(r"""from\s*["'`]\./(assets/[^"'`]+)["'`]""", entry)


def find_viewer_component(web: XWeb, entry: str) -> tuple[str, str]:
    """閲覧者の情報を渡す部品（viewerId を受け取る）があるファイルと、そこでの公開名"""
    for file in entry_imports(entry):
        source = read_source(web, file)
        component = re.search(r"function ([\w$]+)\(([\w$]+)\)\{[^{}]{0,200}[`\"']viewerId[`\"']in \2\?", source)
        if component is None:
            continue
        exports = source[source.rfind("export{"):]
        exported = find(rf"[{{,]{re.escape(component[1])}(?: as ([\w$]+))?[,}}]", exports, "閲覧者の情報を渡す部品の公開名")
        return file, exported[1] or component[1]
    raise XWebChanged("閲覧者の情報を渡す部品")


def log_in(web: XWeb, entry: str) -> str:
    """入口のファイルを、ログイン済みとして起動するように書き換える"""
    find(r"isAuthenticated:!1", entry, "ログインしているかどうかの指定")
    app = find(r"appShell:([\w$]+)", entry, "画面全体の部品")[1]
    definition = find(rf"function {re.escape(app)}\(\)\{{", entry, "画面全体の部品の中身")
    jsx = find(r"([\w$]+)\.jsxs?\(", entry[definition.end():], "部品を描画する関数")[1]
    file, viewer = find_viewer_component(web, entry)
    wrapper = f"function zhApp(){{return {jsx}.jsx(zhViewer,{{children:{jsx}.jsx({app},{{}})}})}}"
    wrapped = f"{entry[:definition.start()]}{wrapper}{entry[definition.start():]}"
    return f'import{{{viewer} as zhViewer}}from"./{file}";' + wrapped \
        .replace("isAuthenticated:!1", "isAuthenticated:!0") \
        .replace(f"appShell:{app}", "appShell:zhApp")


def pass_definitions(source: str) -> str:
    """サーバーに求める項目の定義（Relay の artifact）ができるたびに、fill_response_entry.ts へ渡す"""
    return re.sub(r"(?<![\w$.])([\w$]+)\.hash=([`\"'][0-9a-f]{32}[`\"'])", r"globalThis.zhDefinition?.(\1),\1.hash=\2", source)


def logged_in_messages(web: XWeb, path: str) -> str:
    """未ログイン用の文言ファイルの名前を、ログイン後用のものに読み替える"""
    language = re.fullmatch(r"assets/messages-logged-out-(.+)-\w+\.json", path)
    if language is None:
        return path
    name = re.compile(rf"messages-logged-in-{re.escape(language[1])}-\w+\.json")
    for file in entry_imports(read_source(web, web.entry)):
        found = name.search(read_source(web, file))
        if found:
            return f"assets/{found[0]}"
    raise XWebChanged(f"ログイン後の文言ファイル（{language[1]}）")


@cache
def read_page(web: XWeb) -> str:
    """すべてのページに使う HTML。PAGE_URL のページだけに要る先読みは除く"""
    page = (web.dir / PAGE_NAME).read_text(encoding="utf-8")
    page = re.sub(r'<link rel="modulepreload"[^>]*/assets/[^>]*>', "", page)
    return re.sub(r'"routeChunkHrefs":\[[^\]]*\]', '"routeChunkHrefs":[]', page)


@cache
def read_file(web: XWeb, path: str) -> XFile | None:
    """X のファイルを、必要なら書き換えて返す"""
    content_type = CONTENT_TYPES.get(Path(path).suffix, "application/octet-stream")
    if path == web.entry:
        return XFile(pass_definitions(log_in(web, read_source(web, path))).encode(), content_type)
    body = read_original(web, logged_in_messages(web, path))
    if body is None:
        return None
    return XFile(pass_definitions(body.decode("utf-8")).encode() if path.endswith(".js") else body, content_type)
