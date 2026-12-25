"""検証スクリプト共通の設定。"""
import hashlib
import os
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TOOLS = ROOT / "tools"
OUT_DIR = TOOLS / "out"
# ZH_E2E_DIST で別の展開済み拡張機能（例: ストア版）を指定できる。指定した場合はビルドしない
DIST_DIR = Path(os.environ.get("ZH_E2E_DIST", ROOT / "dist")).resolve()
DENO = ROOT / ".venv" / "bin" / "deno"


def build_probe(*names: str) -> dict[str, str]:
    """tools/probes/{name}_entry.ts をバンドルして JS のソースを返す。"""
    subprocess.run(
        [str(DENO), "run", "--allow-env", "--allow-read", "--allow-write", "--allow-net",
         str(TOOLS / "build_probe.ts"), *names],
        cwd=ROOT, check=True,
    )
    return {name: (OUT_DIR / f"{name}.js").read_text(encoding="utf-8") for name in names}


def build_extension() -> None:
    if "ZH_E2E_DIST" in os.environ:
        return
    env = {**os.environ, "PATH": f"{DENO.parent}:{os.environ.get('PATH', '')}"}
    subprocess.run([str(DENO), "task", "build"], cwd=ROOT, check=True, env=env)


def prepend_script(dist: Path, target: Path, script: str, parts: tuple[str, ...] = ("content",)) -> Path:
    """content script（parts に background も入れれば、その両方）の前に script を実行するようにしたコピーを作る"""
    shutil.copytree(dist, target)
    for main in (target / part / "main.js" for part in parts):
        # 1.7 までの版には background がない
        if main.exists():
            main.write_text(f"{script}\n{main.read_text(encoding='utf-8')}", encoding="utf-8")
    return target


def speed_up(dist: Path, target: Path, parts: tuple[str, ...] = ("content", "background"), speed: int = 10) -> Path:
    """拡張機能の待ち時間と時計だけを speed 倍にしたコピーを作る（長く待つ動作や大人数の確認用）"""
    return prepend_script(dist, target, f"""{{
  const [wait, now, start] = [globalThis.setTimeout.bind(globalThis), Date.now.bind(Date), Date.now()];
  globalThis.setTimeout = (run, ms = 0, ...args) => wait(run, ms / {speed}, ...args);
  Date.now = () => start + (now() - start) * {speed};
}}""", parts)


def shorten_countdown(dist: Path, target: Path) -> Path:
    """「○秒後に…」と表示して待つ時間だけをほとんどなくしたコピーを作る。X の画面を待つ時間は変えない。

    表示を1回書き換えるごとに、時計を10秒進める。
    """
    return prepend_script(dist, target, """{
  const [wait, now] = [globalThis.setTimeout.bind(globalThis), Date.now.bind(Date)];
  const isCounting = () => /\\d+秒後/.test(document.getElementById("zombie-hunter-notification")?.textContent ?? "");
  let skippedMs = 0;
  Date.now = () => now() + skippedMs;
  globalThis.setTimeout = (run, ms = 0, ...args) =>
    isCounting() ? wait(() => { skippedMs += 10_000; run(...args); }, 10) : wait(run, ms, ...args);
}""")


def unpacked_extension_id(path: Path) -> str:
    """パッケージ化されていない拡張機能の ID（Chromium はパスの SHA-256 から作る）。"""
    digest = hashlib.sha256(str(path).encode()).hexdigest()[:32]
    return "".join(chr(ord("a") + int(c, 16)) for c in digest)
