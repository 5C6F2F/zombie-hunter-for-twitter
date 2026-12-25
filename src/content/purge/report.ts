// 報告画面の操作。
// 報告画面は「理由の選択 → 次へ → 完了」だが、理由の並び順は投稿によって変わり、
// 連続して報告すると、旧UIは「次へ」を押しても画面が進まず、新UIは「エラー」と出て「OK」で閉じるしかなくなる（レート制限）。
// 手順を決め打ちにせず、いま表示されている画面を見てやることを決める。
import { sleep } from "../../lib/lib.ts";
import { failure, Result, success } from "../../lib/result.ts";
import {
  completeButtonKeyWordPattern,
  completeButtonSelector,
  dialogSelector,
  nextButtonKeyWordPattern,
  nextButtonSelector,
  reportErrorCloseKeyWordPattern,
  reportErrorSelector,
  reportReasonSelector,
  spamKeyWordPattern,
} from "../consts.ts";
import { click, isDisabled, isShown, normalizedText, waitFor } from "../lib.ts";
import { showCountdown } from "../notification.ts";
import { ReportError } from "./errors.ts";

export type ReportScreen =
  | {
    readonly kind: "ChooseReason";
    readonly options: readonly HTMLElement[];
  }
  | { readonly kind: "Completed"; readonly button: HTMLElement }
  /** 受け付けられなかった（新UI）。button を押すと報告画面が閉じる */
  | { readonly kind: "Rejected"; readonly button: HTMLElement }
  | { readonly kind: "Other" };

const rateLimitWaitSeconds = 10;
export const maxRateLimitRetries = 6;
const reportTimeoutMs = 3 * 60 * 1000;

function findDialogButton(
  pattern: RegExp,
  isTarget: (dialog: Element) => boolean = () => true,
): HTMLElement | null {
  const dialogs = Array.from(document.querySelectorAll(dialogSelector));
  for (const dialog of dialogs.filter(isTarget)) {
    const button = Array.from(dialog.querySelectorAll<HTMLElement>("button"))
      .find((b) => isShown(b) && pattern.test(normalizedText(b)));
    if (button) {
      return button;
    }
  }
  return null;
}

export function findEnabledNextButton(): HTMLElement | null {
  const button = document.querySelector<HTMLElement>(nextButtonSelector) ??
    findDialogButton(nextButtonKeyWordPattern);
  return button && !isDisabled(button) ? button : null;
}

export function detectReportScreen(): ReportScreen {
  const complete =
    document.querySelector<HTMLElement>(completeButtonSelector) ??
      findDialogButton(completeButtonKeyWordPattern);
  if (complete) {
    return { kind: "Completed", button: complete };
  }
  const options = Array.from(
    document.querySelectorAll<HTMLElement>(reportReasonSelector),
  ).filter(isShown);
  if (options.length > 0) {
    return { kind: "ChooseReason", options };
  }
  const closeError = findDialogButton(
    reportErrorCloseKeyWordPattern,
    (dialog) => dialog.querySelector(reportErrorSelector) !== null,
  );
  return closeError
    ? { kind: "Rejected", button: closeError }
    : { kind: "Other" };
}

/** 「スパム」で始まる選択肢を優先し、なければ「スパム」を含む選択肢 */
export function pickSpamOption(
  options: readonly HTMLElement[],
): HTMLElement | null {
  const texts = options.map(normalizedText);
  const index = texts.findIndex((text) =>
    spamKeyWordPattern.exec(text)?.index === 0
  );
  const fallback = texts.findIndex((text) => spamKeyWordPattern.test(text));
  return options[index >= 0 ? index : fallback] ?? null;
}

const optionTexts = (options: readonly HTMLElement[]): string[] =>
  options.map((option) => normalizedText(option).slice(0, 20));

export async function waitRateLimit(): Promise<void> {
  console.warn(
    `Rate limited. Waiting ${rateLimitWaitSeconds} seconds before retry...`,
  );
  await showCountdown(
    rateLimitWaitSeconds,
    (sec) => `レート制限待機中... ${sec}秒後にリトライします`,
  );
}

/** 報告画面が開くのを待つ */
export const waitReportDialog = (): Promise<boolean | null> =>
  waitFor(() => detectReportScreen().kind !== "Other" || null, 5000);

/** 開いている報告画面でスパムとして報告し、完了まで進める */
export async function submitSpamReport(): Promise<Result<null, ReportError>> {
  const deadline = Date.now() + reportTimeoutMs;
  let lastSubmittedOptions: string | null = null;
  let rateLimitRetries = 0;

  while (Date.now() < deadline) {
    const screen = detectReportScreen();

    if (screen.kind === "Completed") {
      click(screen.button);
      return success(null);
    }

    if (screen.kind === "Rejected") {
      click(screen.button);
      return failure({ kind: "ReportRejected" });
    }

    if (screen.kind === "Other") {
      await sleep(200);
      continue;
    }

    const texts = optionTexts(screen.options);
    const signature = texts.join("\n");

    if (lastSubmittedOptions !== null) {
      if (signature !== lastSubmittedOptions) {
        // スパムを選んだ後に別の質問が出た。何を選ぶべきか分からないので止める
        return failure({ kind: "SpamOptionNotFound", options: texts });
      }
      // 送信したのに同じ画面のまま = レート制限
      rateLimitRetries++;
      if (rateLimitRetries > maxRateLimitRetries) {
        return failure({ kind: "RateLimited" });
      }
      await waitRateLimit();
    }

    const spam = pickSpamOption(screen.options);
    if (!spam) {
      return failure({ kind: "SpamOptionNotFound", options: texts });
    }
    click(spam);

    const next = await waitFor(findEnabledNextButton, 2000);
    if (!next) {
      return failure({ kind: "NextButtonNotFound" });
    }
    click(next);
    lastSubmittedOptions = signature;

    // 画面が切り替わるのを待つ。切り替わらなければ次の周回でレート制限として扱う
    await waitFor(
      () => detectReportScreen().kind !== "ChooseReason" || null,
      5000,
    );
  }

  return failure({ kind: "ReportNotCompleted" });
}
