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
} from "../menu.ts";
import { getPostAuthor } from "../post.ts";
import { Target, waitForTargetPost } from "../target.ts";
import { setTargetBlockState } from "../targetBlock.ts";
import { isRetryable, PurgeError } from "./errors.ts";
import {
  maxRateLimitRetries,
  submitSpamReport,
  waitRateLimit,
  waitReportDialog,
} from "./report.ts";

const findPostTimeoutMs = 15000;
const maxReportRetries = 2;

export type BlockOutcome =
  | { readonly kind: "Blocked" }
  | { readonly kind: "AlreadyBlocked" }
  /** 報告後にポストが表示されなくなった等で確かめられなかった */
  | { readonly kind: "Unknown"; readonly reason: BlockError | "PostNotFound" };

export type PurgeSuccess = {
  readonly block: BlockOutcome;
  /** いまのユーザーID。登録した後に変更されていることがある */
  readonly currentId: string | null;
};

/** 成功したら、報告したポストの投稿者のIDを返す */
async function reportOnce(
  target: Target,
): Promise<Result<string | null, PurgeError>> {
  const post = await waitForTargetPost(target, findPostTimeoutMs);
  if (!post.isSuccess) {
    return post;
  }
  const currentId = getPostAuthor(post.value)?.id ?? null;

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
  const submitted = await submitSpamReport();
  return submitted.isSuccess ? success(currentId) : submitted;
}

async function report(
  target: Target,
  retries = 0,
  rejections = 0,
): Promise<Result<string | null, PurgeError>> {
  const result = await reportOnce(target);
  if (result.isSuccess) {
    return result;
  }

  if (result.error.kind === "ReportRejected") {
    if (rejections >= maxRateLimitRetries) {
      return failure({ kind: "RateLimited" });
    }
    await waitRateLimit();
    return await report(target, retries, rejections + 1);
  }

  if (!isRetryable(result.error) || retries >= maxReportRetries) {
    return result;
  }
  console.warn(`Report retry ${retries + 1}:`, result.error);
  // 開いたままのメニューやダイアログを閉じてからやり直す
  if (findOpenMenu()) {
    pressEscape(findOpenMenu() ?? document);
  }
  await sleep(500);
  return await report(target, retries + 1, rejections);
}

/** 非表示ボタンを押した時点でブロックしているはずなので、ここでは確認と取りこぼしの補完だけ */
async function ensureBlocked(target: Target): Promise<BlockOutcome> {
  const result = await setTargetBlockState(target, "blocked", 5000);
  if (result.isSuccess) {
    return result.value === "changed"
      ? { kind: "Blocked" }
      : { kind: "AlreadyBlocked" };
  }
  switch (result.error.kind) {
    case "PostUnavailable":
    case "PageNotLoaded":
    case "PostNotFound":
      return { kind: "Unknown", reason: "PostNotFound" };
    default:
      return { kind: "Unknown", reason: result.error.kind };
  }
}

export async function purge(
  target: Target,
): Promise<Result<PurgeSuccess, PurgeError>> {
  const reported = await report(target);
  if (!reported.isSuccess) {
    return reported;
  }
  // 報告画面が閉じきる前にメニューを開こうとすると失敗するので少し待つ
  await sleep(1000);
  return success({
    block: await ensureBlocked(target),
    currentId: reported.value,
  });
}
