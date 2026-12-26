// 報告画面の操作: 理由の選択 → 次へ → 完了
// 理由の並び順は投稿によって変わるので、手順を決め打ちにせず、いま表示されている画面を見てやることを決める。
// 連続して報告すると、受け付けられなくなる（レート制限）。そのときの画面は次のようになる。
// - 旧UI: 開くときは「エラー … OK」の画面が上に重なる。「次へ」を押したときは、何も言わずに同じ選択肢へ戻る
// - 新UI: どちらのときも、選択肢の代わりに「エラー … OK」が出る
import { failure, Result, success } from "../../lib/result.ts";
import {
  completeButtonKeyWordPattern,
  completeButtonSelector,
  dialogSelector,
  loadErrorPatterns,
  nextButtonKeyWordPattern,
  nextButtonSelector,
  reportErrorDialogSelector,
  reportErrorSelector,
  reportReasonSelector,
  spamKeyWordPattern,
} from "../consts.ts";
import {
  click,
  isDisabled,
  isShown,
  matchesAny,
  normalizedText,
  waitFor,
  waitForChange,
} from "../lib.ts";
import { ReportError } from "./errors.ts";

type AnsweredScreen =
  | {
    readonly kind: "ChooseReason";
    readonly options: readonly HTMLElement[];
  }
  | { readonly kind: "Completed"; readonly button: HTMLElement }
  /** 受け付けられなかった */
  | { readonly kind: "Rejected" };

export type ReportScreen =
  | AnsweredScreen
  /** 報告画面は出ているが、サーバーの応答を待っていて中身がない */
  | { readonly kind: "Loading" }
  | { readonly kind: "NotOpened" };

const openTimeoutMs = 5000;
const answerTimeoutMs = 30000;

const shownDialogs = (): Element[] =>
  Array.from(document.querySelectorAll(dialogSelector)).filter(isShown);

function findDialogButton(pattern: RegExp): HTMLElement | null {
  for (const dialog of shownDialogs()) {
    const button = Array.from(dialog.querySelectorAll<HTMLElement>("button"))
      .find((b) => isShown(b) && pattern.test(normalizedText(b)));
    if (button) {
      return button;
    }
  }
  return null;
}

const isErrorDialog = (dialog: Element): boolean =>
  Array.from(dialog.querySelectorAll(reportErrorSelector)).some((alert) =>
    normalizedText(alert) !== ""
  ) ||
  (dialog.matches(reportErrorDialogSelector) &&
    matchesAny(loadErrorPatterns, normalizedText(dialog)));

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
  const dialogs = shownDialogs();
  if (dialogs.some(isErrorDialog)) {
    return { kind: "Rejected" };
  }
  return { kind: dialogs.length > 0 ? "Loading" : "NotOpened" };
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

const waitForAnswer = (): Promise<AnsweredScreen | null> =>
  waitFor(() => {
    const screen = detectReportScreen();
    return screen.kind === "Loading" || screen.kind === "NotOpened"
      ? null
      : screen;
  }, answerTimeoutMs);

/** メニューから報告の項目を押した後の画面で、スパムとして報告し、完了まで進める */
export async function submitSpamReport(): Promise<Result<null, ReportError>> {
  const isOpened = await waitFor(
    () => detectReportScreen().kind !== "NotOpened" || null,
    openTimeoutMs,
  );
  if (!isOpened) {
    return failure({ kind: "ReportDialogNotOpened" });
  }

  const opened = await waitForAnswer();
  if (!opened) {
    return failure({ kind: "ReportReasonsNotShown" });
  }
  if (opened.kind !== "ChooseReason") {
    return await finishReport(opened);
  }

  const reasons = optionTexts(opened.options);
  const spam = pickSpamOption(opened.options);
  if (!spam) {
    return failure({ kind: "SpamOptionNotFound", options: reasons });
  }
  click(spam);
  const next = await waitFor(findEnabledNextButton, 2000);
  if (!next) {
    return failure({ kind: "NextButtonNotFound" });
  }
  click(next);

  // 送っている間は選択肢が消えるので、消えてから出てきた画面を見る。消えるのは一瞬のこともある
  await waitForChange(
    () => detectReportScreen().kind !== "ChooseReason" || null,
    openTimeoutMs,
  );
  const submitted = await waitForAnswer();
  if (!submitted) {
    return failure({ kind: "ReportNotCompleted" });
  }
  if (submitted.kind !== "ChooseReason") {
    return await finishReport(submitted);
  }
  const options = optionTexts(submitted.options);
  return failure(
    options.join("\n") === reasons.join("\n")
      ? { kind: "ReportRejected" }
      // 別の質問が出た。何を選ぶべきか分からないので、答えない
      : { kind: "SpamOptionNotFound", options },
  );
}

async function finishReport(
  screen: Exclude<AnsweredScreen, { readonly kind: "ChooseReason" }>,
): Promise<Result<null, ReportError>> {
  if (screen.kind === "Rejected") {
    return failure({ kind: "ReportRejected" });
  }
  click(screen.button);
  // X は完了をサーバーに伝え、元のページに戻してから閉じる。閉じる前に次の人へ進むと、その移動が取り消される
  await waitFor(
    () => detectReportScreen().kind === "NotOpened" || null,
    openTimeoutMs,
  );
  return success(null);
}
