// 通報処理: 対象のポストを探す → スパムとして報告する → ブロック済みか確かめる
import { failure, Result, success } from "../../lib/result.ts";
import { sleep } from "../../lib/lib.ts";
import { click, pressEscape } from "../lib.ts";
import {
  BlockError,
  closeMenu,
  findOpenMenu,
  findReportMenuItem,
  openPostMenu,
  setBlockState,
} from "../menu.ts";
import { waitForUserPost } from "../target.ts";
import { isRetryable, PurgeError } from "./errors.ts";
import { submitSpamReport, waitReportDialog } from "./report.ts";

const findPostTimeoutMs = 15000;
const maxReportAttempts = 3;

export type BlockOutcome =
  | { readonly kind: "Blocked" }
  | { readonly kind: "AlreadyBlocked" }
  /** 報告後にポストが表示されなくなった等で確かめられなかった */
  | { readonly kind: "Unknown"; readonly reason: BlockError | "PostNotFound" };

async function reportOnce(id: string): Promise<Result<null, PurgeError>> {
  const post = await waitForUserPost(id, findPostTimeoutMs);
  if (!post.isSuccess) {
    return post;
  }

  const opened = await openPostMenu(post.value);
  if (!opened.isSuccess) {
    return failure({ kind: "Menu", error: opened.error });
  }

  const reportItem = findReportMenuItem();
  if (!reportItem) {
    await closeMenu(opened.value);
    return failure({ kind: "ReportMenuItemNotFound" });
  }
  click(reportItem);

  if (!(await waitReportDialog())) {
    return failure({ kind: "ReportDialogNotOpened" });
  }
  return await submitSpamReport();
}

async function report(id: string): Promise<Result<null, PurgeError>> {
  let result = await reportOnce(id);
  for (
    let attempt = 1;
    attempt < maxReportAttempts && !result.isSuccess &&
    isRetryable(result.error);
    attempt++
  ) {
    console.warn(`Report retry ${attempt}:`, result.error);
    // 開いたままのメニューやダイアログを閉じてからやり直す
    if (findOpenMenu()) {
      pressEscape(findOpenMenu() ?? document);
    }
    await sleep(500);
    result = await reportOnce(id);
  }
  return result;
}

/** 非表示ボタンを押した時点でブロックしているはずなので、ここでは確認と取りこぼしの補完だけ */
async function ensureBlocked(id: string): Promise<BlockOutcome> {
  const post = await waitForUserPost(id, 5000);
  if (!post.isSuccess) {
    return { kind: "Unknown", reason: "PostNotFound" };
  }
  const result = await setBlockState(post.value, "blocked");
  if (!result.isSuccess) {
    return { kind: "Unknown", reason: result.error };
  }
  return result.value === "changed"
    ? { kind: "Blocked" }
    : { kind: "AlreadyBlocked" };
}

export async function purge(
  id: string,
): Promise<Result<BlockOutcome, PurgeError>> {
  const reported = await report(id);
  if (!reported.isSuccess) {
    return reported;
  }
  // 報告画面が閉じきる前にメニューを開こうとすると失敗するので少し待つ
  await sleep(1000);
  return success(await ensureBlocked(id));
}
