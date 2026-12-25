import { BlockError, MenuError } from "../menu.ts";
import { TargetBlockError } from "../targetBlock.ts";

export type ReportError =
  | { readonly kind: "Menu"; readonly error: MenuError }
  | { readonly kind: "ReportMenuItemNotFound" }
  | { readonly kind: "ReportDialogNotOpened" }
  /** 報告画面は開いたが、理由の選択肢が出てこない */
  | { readonly kind: "ReportReasonsNotShown" }
  | { readonly kind: "SpamOptionNotFound"; readonly options: readonly string[] }
  | { readonly kind: "NextButtonNotFound" }
  /** 報告が受け付けられなかった（レート制限） */
  | { readonly kind: "ReportRejected" }
  /** 報告を送った後の画面が分からない。受け付けられた可能性もある */
  | { readonly kind: "ReportNotCompleted" };

export type PurgeError =
  | TargetBlockError
  | ReportError
  | { readonly kind: "Unexpected"; readonly message: string };

/** 描画が間に合わなかったときなど、メニューを開くところからすぐにやり直せば成功しうるもの */
export const isRetryable = (error: PurgeError): boolean =>
  error.kind === "Block" || error.kind === "Menu" ||
  error.kind === "ReportMenuItemNotFound" ||
  error.kind === "ReportDialogNotOpened";

/**
 * 通報できなかった人を、次にどうするか
 * - Wait: 制限や通信の失敗。間隔を空けて、できるまで何度でもやり直す。
 *   何度繰り返しても、報告やブロックが重複しないものに限る
 * - Postpone: ポストはあるのに操作できない。ほかの人を先に進めて、後でやり直す。
 *   ほかの人は通報できているのに3回できなければ、リストに残す
 * - TryFew: 何度もやり直す意味がないか、二重に報告するおそれがある。3回できなければ、リストに残す
 * - Skip: 対象だけが見つからない。すぐにやり直しても変わらないので、リストに残す
 */
export type NextStep = "Wait" | "Postpone" | "TryFew" | "Skip";

export function nextStepFor(error: PurgeError): NextStep {
  switch (error.kind) {
    case "PageNotLoaded":
    case "BlockRejected":
    case "ReportRejected":
    case "ReportDialogNotOpened":
    case "ReportReasonsNotShown":
      return "Wait";
    case "PostNotFound":
      return error.isOnlyTargetMissing ? "Skip" : "TryFew";
    case "SpamOptionNotFound":
    case "ReportNotCompleted":
      return "TryFew";
    case "PostUnavailable":
    case "Block":
    case "Menu":
    case "ReportMenuItemNotFound":
    case "NextButtonNotFound":
    case "Unexpected":
      return "Postpone";
  }
}

const menuErrorMessages: Readonly<Record<MenuError, string>> = {
  MenuButtonNotFound: "ポストのメニューボタンが見つかりません",
  MenuNotOpened: "ポストのメニューが開きません",
};

export function describeBlockError(error: BlockError): string {
  switch (error) {
    case "MenuButtonNotFound":
    case "MenuNotOpened":
      return menuErrorMessages[error];
    case "BlockMenuItemNotFound":
      return "メニューにブロックの項目が見つかりません";
    case "BlockConfirmNotFound":
      return "ブロックの確認ボタンが見つからず、ブロック状態も変わりませんでした";
  }
}

export function describeError(error: PurgeError): string {
  switch (error.kind) {
    case "PostUnavailable":
      return "ポストが削除済みか、アカウントが凍結・削除されています";
    case "PageNotLoaded":
      return "レート制限などでページを読み込めません";
    case "PostNotFound":
      return `ページ内のポスト${error.postsOnPage}件の中に対象が見つかりません（X の画面が変わった可能性があります）`;
    case "Menu":
      return menuErrorMessages[error.error];
    case "Block":
      return describeBlockError(error.error);
    case "BlockRejected":
      return "レート制限でブロックの操作が受け付けられません";
    case "ReportMenuItemNotFound":
      return "メニューに報告の項目が見つかりません";
    case "ReportDialogNotOpened":
      return "報告画面が開きません";
    case "ReportReasonsNotShown":
      return "報告画面に選択肢が出てきません";
    case "SpamOptionNotFound":
      return `報告理由に「スパム」が見つかりません（選択肢: ${
        error.options.join(" / ") || "なし"
      }）`;
    case "NextButtonNotFound":
      return "報告画面の「次へ」ボタンが見つかりません";
    case "ReportRejected":
      return "レート制限で報告が受け付けられません";
    case "ReportNotCompleted":
      return "報告が完了したかどうか分かりません";
    case "Unexpected":
      return `予期しないエラーが起きました（${error.message}）`;
  }
}
