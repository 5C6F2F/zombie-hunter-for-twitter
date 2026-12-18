"""検証スクリプト共通の設定。"""
import hashlib
import os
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


def unpacked_extension_id(path: Path) -> str:
    """パッケージ化されていない拡張機能の ID（Chromium はパスの SHA-256 から作る）。"""
    digest = hashlib.sha256(str(path).encode()).hexdigest()[:32]
    return "".join(chr(ord("a") + int(c, 16)) for c in digest)
