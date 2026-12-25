// ブロックの操作で一瞬だけ出る画面（メニュー・確認画面・その周りの暗い背景）を見せずに操作する
import {
  confirmOverlaySelector,
  hiddenOverlayAttribute,
  openMenuSelector,
} from "./consts.ts";
import { waitForChange } from "./lib.ts";

const overlayCloseTimeoutMs = 1500;

const scrollEventTypes = ["wheel", "touchmove"] as const;

/** メニューや確認画面を開くと、X はここに要素を1つ加える。旧UIは #layers の中、新UIは body の直下 */
const overlayRoots = (): HTMLElement[] =>
  [
    ...document.body.children,
    ...(document.getElementById("layers")?.children ?? []),
  ].filter((root) => root instanceof HTMLElement);

export const isInHiddenOverlay = (element: Element): boolean =>
  element.closest(`[${hiddenOverlayAttribute}]`) !== null;

function hide(root: HTMLElement): void {
  root.setAttribute(hiddenOverlayAttribute, "");
  // display: none にすると表示中のボタンを探す処理から外れてしまうので、透明にする
  root.style.setProperty("opacity", "0", "important");
}

function show(root: HTMLElement): void {
  root.removeAttribute(hiddenOverlayAttribute);
  root.style.removeProperty("opacity");
}

/**
 * action の間に新しく開いたもののうち、中に selector の要素があるものを、描画される前に隠す。
 * 閉じた後もフェードアウトの間は残ることがあるので、消えてから終える（先に戻すと暗い背景などが一瞬見える）。
 *
 * ページ全体に効くスタイルを足して隠すと、要素の多い本物の旧UIではスタイルの計算に数秒かかり、ページが固まる。
 */
async function withHidden<T>(
  selector: string,
  action: () => Promise<T>,
): Promise<T> {
  const existing = new Set(overlayRoots());
  const findOpened = (): HTMLElement[] =>
    overlayRoots().filter((root) =>
      !existing.has(root) && root.querySelector(selector) !== null
    );
  // 新UIは、開いている間 overflow: hidden でスクロールを止めるので、操作のたびにスクロールバーが点滅する。
  // スクロールバーは出したままにして、代わりにホイールなどの操作を止める。
  // 止めないと、大きくスクロールしたときに操作中のポストがページから取り除かれ、メニューが閉じてしまう
  const { overflow } = document.body.style;
  const observer = new MutationObserver(() => {
    const opened = findOpened();
    opened.filter((root) => !isInHiddenOverlay(root)).forEach(hide);
    // 先に別の画面が止めていたときは、そのままにする
    if (
      opened.length > 0 && overflow !== "hidden" &&
      document.body.style.overflow === "hidden"
    ) {
      document.body.style.overflow = overflow;
    }
  });
  const preventScroll = (event: Event): void => {
    if (findOpened().length > 0) {
      event.preventDefault();
    }
  };
  observer.observe(document.body, {
    attributeFilter: ["style"],
    childList: true,
    subtree: true,
  });
  scrollEventTypes.forEach((type) =>
    globalThis.addEventListener(type, preventScroll, {
      capture: true,
      passive: false,
    })
  );

  try {
    const result = await action();
    await waitForChange(
      () => findOpened().length === 0 || null,
      overlayCloseTimeoutMs,
    );
    return result;
  } finally {
    scrollEventTypes.forEach((type) =>
      globalThis.removeEventListener(type, preventScroll, { capture: true })
    );
    observer.disconnect();
    findOpened().forEach(show);
  }
}

/** 確認画面と、その周りの暗い背景を隠す */
export const withHiddenConfirm = <T>(action: () => Promise<T>): Promise<T> =>
  withHidden(confirmOverlaySelector, action);

/**
 * ポストのメニューを隠す。確認画面は隠さない。
 * 非表示ボタンを押すとポストを先に隠すので、位置の基準を失ったメニューが画面の左上に出る。
 */
export const withHiddenMenu = <T>(action: () => Promise<T>): Promise<T> =>
  withHidden(openMenuSelector, action);
