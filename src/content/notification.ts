import { sleep } from "../lib/lib.ts";
import { notificationId } from "./consts.ts";

export type NotificationLevel = "info" | "warn" | "error";

const backgroundColors: Readonly<Record<NotificationLevel, string>> = {
  info: "#1D9BF0",
  warn: "#F59E0B",
  error: "#F4212E",
};

// 読み終わるまで残しておく時間
const temporaryDurationMs = 5000;

/** 画面上部に処理の状況を表示する。前の表示は置き換える */
export function showNotification(
  message: string,
  level: NotificationLevel = "info",
): HTMLElement {
  removeNotification();

  const notification = document.createElement("div");
  notification.textContent = `Zombie Hunter: ${message}`;
  notification.id = notificationId;

  notification.style.position = "fixed";
  notification.style.top = "20px";
  notification.style.left = "50%";
  notification.style.transform = "translateX(-50%)";
  notification.style.maxWidth = "min(90vw, 560px)";
  notification.style.backgroundColor = backgroundColors[level];
  notification.style.color = "white";
  notification.style.padding = "12px 24px";
  notification.style.borderRadius = "8px";
  notification.style.zIndex = "10000";
  notification.style.fontWeight = "bold";
  notification.style.boxShadow = "0 4px 6px rgba(0, 0, 0, 0.1)";
  notification.style.pointerEvents = "none";
  notification.style.whiteSpace = "pre-wrap";

  document.body.appendChild(notification);
  return notification;
}

/** しばらくすると自動で消える表示。ふだんの閲覧中に出すもの（作業用のタブの結果は、後から見られるよう残す） */
export function showTemporaryNotification(
  message: string,
  level: NotificationLevel,
): void {
  const notification = showNotification(message, level);
  setTimeout(() => notification.remove(), temporaryDurationMs);
}

/** 残り秒数を表示しながら待つ */
export async function showCountdown(
  seconds: number,
  describe: (remaining: number) => string,
): Promise<void> {
  for (let remaining = seconds; remaining > 0; remaining--) {
    showNotification(describe(remaining), "warn");
    await sleep(1000);
  }
  removeNotification();
}

export function removeNotification(): void {
  document.getElementById(notificationId)?.remove();
}
