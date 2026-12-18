"""普段のブラウザで確認するためのファイルを作る。

X は自動操作のブラウザ（Playwright など）からのログインを制限するので、
実際の X での確認は普段のブラウザに拡張機能を読み込み、DevTools のコンソールで行う。

    .venv/bin/python tools/console_probe.py [出力先]   # 既定: ~/Downloads/zombie-hunter-test

出力:
    extension/        「パッケージ化されていない拡張機能を読み込む」で選ぶ（flatpak 版のブラウザでも読める場所に置く）
    console_probe.js  x.com を開いた状態で DevTools のコンソールに貼り付ける
"""
import shutil
import sys
from pathlib import Path

from common import DIST_DIR, build_extension, build_probe


def main() -> None:
    out = Path(sys.argv[1]).expanduser() if len(sys.argv) > 1 else Path.home() / "Downloads" / "zombie-hunter-test"
    build_extension()
    probe = build_probe("console_probe")["console_probe"]
    out.mkdir(parents=True, exist_ok=True)
    shutil.rmtree(out / "extension", ignore_errors=True)
    shutil.copytree(DIST_DIR, out / "extension")
    # 2回貼り付けても宣言が衝突しないよう関数で包む
    (out / "console_probe.js").write_text(f"(() => {{\n{probe}\n}})();\n", encoding="utf-8")
    print(f"extension: {out / 'extension'}")
    print(f"probe:     {out / 'console_probe.js'}")


if __name__ == "__main__":
    main()
