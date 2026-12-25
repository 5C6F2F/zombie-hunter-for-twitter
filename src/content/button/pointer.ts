// 非表示ボタンと、その周りのマウス操作の受け取り。
// X に届く前（window の capture）に受け取り、X に渡すかどうかを決める
import { sleep } from "../../lib/lib.ts";
import { ZombiesMap } from "../../lib/zombiesMap.ts";
import { hideButtonClassName } from "../consts.ts";
import { isShown } from "../lib.ts";
import { showTemporaryNotification } from "../notification.ts";
import { isInHiddenOverlay } from "../overlay.ts";
import { nearestPost } from "../post.ts";
import {
  currentPhase,
  hideAndBlock,
  Phase,
  waitForOperations,
} from "./hideAndBlock.ts";

/** 最後に非表示ボタンを押した位置と時刻 */
type Press = { readonly x: number; readonly y: number; readonly at: number };

/** offset は、ボタンの中心がポインターから下にずれている量 */
type NextButton = { readonly button: HTMLElement; readonly offset: number };

type Decision =
  /** 非表示ボタンを押した。offset は、続けて押していて少し外れたときのずれ */
  | {
    readonly kind: "Press";
    readonly button: HTMLElement;
    readonly offset: number;
  }
  /** 続けて押しているが、次のポストのボタンがない。X に渡すとポストなどが開いてしまうので捨てる */
  | { readonly kind: "Ignore" }
  /** ブロックの操作中に別の場所を押した。X に渡すとメニューが閉じたりページが移動したりするので、終わるまで待つ */
  | { readonly kind: "Hold" }
  | { readonly kind: "Pass" };

const eventTypes = [
  "pointerdown",
  "mousedown",
  "pointerup",
  "mouseup",
  "click",
  "dblclick",
] as const;

// 続けて押しているとみなす間隔と、その間にポインターが動いてもよい距離
const repeatMs = 1000;
const repeatDistance = 10;

// 続けて押しているときに、次のポストのボタンを押したとみなす範囲。
// 次のポストのボタンは、「リポストしました」の見出しで約20px、新UIでは消した行1つにつき1px、上下にずれる
const nextButtonRange = { x: 24, y: 48 };

// ユーザーの操作を待たせる時間の上限。通信が遅いとメニューの項目がなかなか出ないことがある
const maxHoldMs = 2000;

const hideButtonSelector = `.${hideButtonClassName}`;

/** 押された場所にある要素。隠して操作しているメニューや確認画面は、ないものとして扱う */
function elementAt(
  { target, clientX, clientY }: MouseEvent,
): Element | undefined {
  const element = target instanceof Element ? target : undefined;
  return element && isInHiddenOverlay(element)
    ? document.elementsFromPoint(clientX, clientY)
      .find((other) => !isInHiddenOverlay(other))
    : element;
}

/** 押された場所に近い、表示中の非表示ボタン */
function findNextButton(
  { clientX, clientY }: MouseEvent,
): NextButton | undefined {
  return Array.from(document.querySelectorAll<HTMLElement>(hideButtonSelector))
    .filter(isShown)
    .flatMap((button): NextButton[] => {
      const { left, top, width, height } = button.getBoundingClientRect();
      const offset = top + height / 2 - clientY;
      return Math.abs(left + width / 2 - clientX) <= nextButtonRange.x &&
          Math.abs(offset) <= nextButtonRange.y
        ? [{ button, offset }]
        : [];
    })
    .sort((a, b) => Math.abs(a.offset) - Math.abs(b.offset))[0];
}

const isRepeated = (event: MouseEvent, last: Press): boolean =>
  event.timeStamp - last.at < repeatMs &&
  Math.hypot(event.clientX - last.x, event.clientY - last.y) <= repeatDistance;

function decide(
  event: MouseEvent,
  last: Press | null,
  phase: Phase,
): Decision {
  const button = elementAt(event)?.closest<HTMLElement>(hideButtonSelector);
  if (button) {
    return { kind: "Press", button, offset: 0 };
  }
  // 拡張機能がメニューを開くために送ったもの
  if (!event.isTrusted) {
    return { kind: "Pass" };
  }
  if (last && isRepeated(event, last)) {
    // 確認画面が出ているときは、勢いで答えてしまわないよう、続けて押した分は捨てる
    const next = phase === "Asking" ? undefined : findNextButton(event);
    return next ? { kind: "Press", ...next } : { kind: "Ignore" };
  }
  return phase === "Operating" ? { kind: "Hold" } : { kind: "Pass" };
}

function press(zombies: ZombiesMap, button: HTMLElement): void {
  const post = nearestPost(button);
  // 既に隠したポストのボタンが、スクリプトなどから押されることがある
  if (!post || !isShown(button)) {
    return;
  }
  // 拡張機能が更新されると、開いたままのページからはリストに保存できない
  if (chrome.runtime?.id === undefined) {
    showTemporaryNotification(
      "拡張機能が更新されました。ページを再読み込みしてください",
      "warn",
    );
    return;
  }
  hideAndBlock(zombies, post).catch((error: unknown) => {
    console.error("[Zombie Hunter for Twitter]", error);
    showTemporaryNotification(`処理に失敗しました: ${String(error)}`, "error");
  });
}

export function listenToPointer(zombies: ZombiesMap): void {
  let last: Press | null = null;
  let held: MouseEvent | null = null;

  /** 待たせていたクリックを、ブロックの操作が終わってから X に渡す */
  async function passLater(event: MouseEvent): Promise<void> {
    const target = elementAt(event);
    held = event;
    await Promise.race([waitForOperations(), sleep(maxHoldMs)]);
    if (held === event && target?.isConnected && currentPhase() !== "Asking") {
      target.dispatchEvent(new MouseEvent("click", event));
    }
  }

  const onEvent = (event: MouseEvent): void => {
    if (event.button !== 0) {
      return;
    }
    const decision = decide(event, last, currentPhase());
    if (decision.kind === "Pass") {
      return;
    }
    event.stopImmediatePropagation();
    // 画像のドラッグや文字の選択、フォーカスの移動、リンク先への移動を起こさない
    if (event.type === "mousedown" || event.type === "click") {
      event.preventDefault();
    }
    if (event.type !== "click") {
      return;
    }
    if (decision.kind === "Hold") {
      void passLater(event);
      return;
    }
    // 確認画面が出ている間は延ばさず、少し経てば答えられるようにする
    if (event.isTrusted && currentPhase() !== "Asking") {
      last = { x: event.clientX, y: event.clientY, at: event.timeStamp };
    }
    if (decision.kind === "Press") {
      press(zombies, decision.button);
      if (decision.offset !== 0) {
        // さらに続けて押せるよう、次のボタンがポインターの下に来るように合わせる
        globalThis.scrollBy({ top: decision.offset, behavior: "instant" });
      }
    }
  };

  eventTypes.forEach((type) =>
    globalThis.addEventListener(type, onEvent, { capture: true })
  );
  // スクロールした後は、同じ位置でも別のものを押すつもりかもしれない
  globalThis.addEventListener("wheel", () => last = null, { passive: true });
}
