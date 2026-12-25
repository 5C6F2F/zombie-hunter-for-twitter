import { sleep } from "../lib/lib.ts";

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

/** find() が値を返すまで待つ。timeoutMs を過ぎたら null */
export async function waitFor<T>(
  find: () => T | null | undefined,
  timeoutMs: number,
  intervalMs = 50,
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
    await sleep(intervalMs);
  }
}

export const waitForElement = <T extends Element = HTMLElement>(
  parent: ParentNode,
  selector: string,
  timeoutMs = 1000,
): Promise<T | null> =>
  waitFor(() => parent.querySelector<T>(selector), timeoutMs);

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
  await sleep(100);
  const openedByPress = isOpened();
  dispatchPointer(element, "pointerup");
  dispatchPointer(element, "mouseup");
  if (!openedByPress) {
    click(element);
    return;
  }
  // 離した直後のクリックも、押したときのものとみなされて無視される
  await sleep(50);
}
