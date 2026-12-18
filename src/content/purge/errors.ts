import { BlockError, MenuError } from "../menu.ts";
import { FindPostError } from "../target.ts";

export type ReportError =
  | { readonly kind: "Menu"; readonly error: MenuError }
  | { readonly kind: "ReportMenuItemNotFound" }
  | { readonly kind: "ReportDialogNotOpened" }
  | { readonly kind: "SpamOptionNotFound"; readonly options: readonly string[] }
  | { readonly kind: "NextButtonNotFound" }
  | { readonly kind: "RateLimited" }
  | { readonly kind: "ReportNotCompleted" };

export type PurgeError = FindPostError | ReportError;

/** 一時的な失敗で、メニューを開くところからやり直せば成功しうるもの */
export const isRetryable = (error: PurgeError): boolean =>
  error.kind === "Menu" || error.kind === "ReportMenuItemNotFound" ||
  error.kind === "ReportDialogNotOpened";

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

export function describePurgeError(error: PurgeError): string {
  switch (error.kind) {
    case "PostUnavailable":
      return "ポストが削除済みか、アカウントが凍結・削除されています";
    case "PageNotLoaded":
      return "ページを読み込めませんでした";
    case "PostNotFound":
      return `ページ内のポスト${error.postsOnPage}件の中に対象が見つかりません（X の画面が変わった可能性があります）`;
    case "Menu":
      return menuErrorMessages[error.error];
    case "ReportMenuItemNotFound":
      return "メニューに報告の項目が見つかりません";
    case "ReportDialogNotOpened":
      return "報告画面が開きません";
    case "SpamOptionNotFound":
      return `報告理由に「スパム」が見つかりません（選択肢: ${
        error.options.join(" / ") || "なし"
      }）`;
    case "NextButtonNotFound":
      return "報告画面の「次へ」ボタンが見つかりません";
    case "RateLimited":
      return "報告が制限されています。時間をおいて再度お試しください";
    case "ReportNotCompleted":
      return "報告が完了しませんでした";
  }
}
