// ブロックの操作で一瞬だけ出る画面（メニュー・確認画面・その周りの暗い背景）を見せずに操作する
import {
  keepOverlayAttribute,
  menuSelectors,
  overlaySelectors,
} from "./consts.ts";
import { waitFor } from "./lib.ts";

const overlayCloseTimeoutMs = 1500;

const onlyNew = (selectors: readonly string[]): string =>
  selectors
    .map((selector) => `${selector}:not([${keepOverlayAttribute}])`)
    .join(", ");

// display: none にすると表示中のボタンを探す処理から外れてしまうので、透明にする。
// 背景は画面全体を覆うので、その間に押された別のポストのボタンなどへクリックを通す
const hideStyle = (selector: string): string =>
  `${selector} {
  opacity: 0 !important;
  transition: none !important;
  animation: none !important;
}
:is(${selector}),
:is(${selector}) * {
  pointer-events: none !important;
}`;

/**
 * action の間に新しく出てくる要素を隠す。
 * 閉じた後もフェードアウトの間は残るので、消えてから元に戻す（先に戻すと暗い背景などが一瞬見える）。
 */
async function withHidden<T>(
  selectors: readonly string[],
  action: () => Promise<T>,
): Promise<T> {
  const newOverlaySelector = onlyNew(selectors);
  const existing = Array.from(document.querySelectorAll(selectors.join(", ")));
  existing.forEach((element) => element.setAttribute(keepOverlayAttribute, ""));

  const style = document.createElement("style");
  style.textContent = hideStyle(newOverlaySelector);
  document.head.appendChild(style);

  try {
    const result = await action();
    await waitFor(
      () => document.querySelector(newOverlaySelector) === null || null,
      overlayCloseTimeoutMs,
    );
    return result;
  } finally {
    style.remove();
    existing.forEach((element) =>
      element.removeAttribute(keepOverlayAttribute)
    );
  }
}

/** 確認画面と、その周りの暗い背景を隠す */
export const withHiddenOverlays = <T>(action: () => Promise<T>): Promise<T> =>
  withHidden(overlaySelectors, action);

/**
 * ポストのメニューを隠す。確認画面は隠さない。
 * 非表示ボタンを押すとポストを先に隠すので、新UIでは位置の基準を失ったメニューが画面の左上に出る。
 */
export const withHiddenMenu = <T>(action: () => Promise<T>): Promise<T> =>
  withHidden(menuSelectors, action);
