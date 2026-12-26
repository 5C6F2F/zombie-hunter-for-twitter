import { sleep } from "../lib/lib.ts";

/**
 * タブを開いたときの URL。
 * 対象のユーザーIDが変わっていると X が URL を書き換えるので、location ではなく最初の URL を使う。
 */
export const initialURL = (): URL =>
  new URL(
    performance.getEntriesByType("navigation")[0]?.name ?? location.href,
  );

/** ログインしているか。X 自身も、この Cookie があるかどうかで判断している */
export const isLoggedIn = (): boolean =>
  /(?:^|;\s*)twid=/.test(document.cookie);

/** タブが背面にあるか。背面では、X の描画が途中で止まることがある */
export const isTabHidden = (): boolean => document.visibilityState === "hidden";

export function click(element: Element): void {
  const clickEvent = new MouseEvent("click", {
    bubbles: true,
    cancelable: true,
    view: window,
  });
  element.dispatchEvent(clickEvent);
}

export function pressEscape(target: Element | Document = document): void {
  target.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Escape",
      code: "Escape",
      bubbles: true,
      cancelable: true,
    }),
  );
}

async function poll<T>(
  find: () => T | null | undefined,
  timeoutMs: number,
  waitNext: () => Promise<void>,
): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const found = find();
    if (found !== null && found !== undefined) {
      return found;
    }
    if (Date.now() >= deadline) {
      return null;
    }
    await waitNext();
  }
}

/** find() が値を返すまで、一定の間隔で調べながら待つ。timeoutMs を過ぎたら null */
export const waitFor = <T>(
  find: () => T | null | undefined,
  timeoutMs: number,
  intervalMs = 50,
): Promise<T | null> => poll(find, timeoutMs, () => sleep(intervalMs));

/** ページの内容が変わるまで待つ。見え方だけが変わることもあるので、変わらなくても少し待ったら戻る */
const nextChange = (): Promise<void> =>
  new Promise((resolve) => {
    const finish = (): void => {
      observer.disconnect();
      clearTimeout(timer);
      resolve();
    };
    const observer = new MutationObserver(finish);
    const timer = setTimeout(finish, 50);
    observer.observe(document, {
      attributes: true,
      childList: true,
      subtree: true,
    });
  });

/**
 * find() が値を返すまで待つ。timeoutMs を過ぎたら null。
 * ページの内容が変わった直後、描画されるより前に調べるので、X のメニューや確認画面を待ち時間なしで操作できる。
 */
export const waitForChange = <T>(
  find: () => T | null | undefined,
  timeoutMs: number,
): Promise<T | null> => poll(find, timeoutMs, nextChange);

/** 次に描画されるまで待つ。タブが隠れていると描画されないので、その場合も少し待ったら戻る */
export const nextPaint = (): Promise<void> =>
  Promise.race([
    new Promise<void>((resolve) =>
      requestAnimationFrame(() => setTimeout(resolve, 0))
    ),
    sleep(50),
  ]);

export const waitForElement = <T extends Element = HTMLElement>(
  parent: ParentNode,
  selector: string,
  timeoutMs = 1000,
): Promise<T | null> =>
  waitFor(() => parent.querySelector<T>(selector), timeoutMs);

export const matchesAny = (
  patterns: readonly RegExp[],
  text: string,
): boolean => patterns.some((pattern) => pattern.test(text));

export const normalizedText = (element: Element): string =>
  (element.textContent ?? "").replace(/\s+/g, " ").trim();

export const isDisabled = (button: Element): boolean =>
  button.hasAttribute("disabled") ||
  button.getAttribute("aria-disabled") === "true";

/** 表示中（display:none などで隠れていない）か */
export const isShown = (element: Element): boolean =>
  element.getClientRects().length > 0;

function dispatchPointer(element: Element, type: string): void {
  const init = {
    bubbles: true,
    cancelable: true,
    view: window,
    button: 0,
    buttons: type.endsWith("down") ? 1 : 0,
  };
  element.dispatchEvent(
    type.startsWith("pointer")
      ? new PointerEvent(type, {
        ...init,
        pointerType: "mouse",
        isPrimary: true,
      })
      : new MouseEvent(type, init),
  );
}

/**
 * メニューなどを開くボタンを押して、離す。
 * 旧UIは click で、新UI（Base UI）は mousedown で開く。押し下げで開いたときに click まで送ると閉じるおそれがあるので送らない。
 * 新UIは、離すまで（pointerup が届くまで）メニューの項目へのクリックを無視するので、開いた後も必ず離す。
 */
export async function press(
  element: Element,
  isOpened: () => boolean,
): Promise<void> {
  dispatchPointer(element, "pointerdown");
  dispatchPointer(element, "mousedown");
  const openedByPress = await waitForChange(() => isOpened() || null, 100);
  dispatchPointer(element, "pointerup");
  dispatchPointer(element, "mouseup");
  if (!openedByPress) {
    click(element);
    return;
  }
  // 離した直後のクリックも、押したときのものとみなされて無視される
  await sleep(0);
}
