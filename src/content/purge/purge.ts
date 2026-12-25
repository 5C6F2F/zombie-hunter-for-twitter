// 通報処理: ブロックしていなければブロックする → スパムとして報告する
// 途中で制限されると最初からやり直すので、同じ人を二重に報告しないよう、報告は必ず最後にする
import { failure, Result, success } from "../../lib/result.ts";
import { sleep } from "../../lib/lib.ts";
import { click, pressEscape } from "../lib.ts";
import {
  closeMenu,
  findOpenMenu,
  findReportMenuItem,
  openPostMenu,
} from "../menu.ts";
import { getPostAuthor } from "../post.ts";
import { Target, waitForTargetPost } from "../target.ts";
import { setTargetBlockState } from "../targetBlock.ts";
import { isRetryable, PurgeError } from "./errors.ts";
import { submitSpamReport } from "./report.ts";

const findPostTimeoutMs = 15000;
const maxQuickRetries = 2;

export type PurgeSuccess =
  /** 新しくブロックした。旧UIはブロックするとホームへ移るので、報告するにはページを開き直す */
  | { readonly kind: "Blocked" }
  | {
    readonly kind: "Reported";
    /** いまのユーザーID。登録した後に変更されていることがある */
    readonly currentId: string | null;
    /** メニューにブロックの項目がなければ、ブロックせずに報告だけする */
    readonly isBlocked: boolean;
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

  const submitted = await submitSpamReport();
  return submitted.isSuccess ? success(currentId) : submitted;
}

/** すぐにやり直せば成功しうる失敗なら、少し待ってやり直す */
async function retryQuickly<T>(
  action: () => Promise<Result<T, PurgeError>>,
  retries = 0,
): Promise<Result<T, PurgeError>> {
  const result = await action();
  if (
    result.isSuccess || !isRetryable(result.error) || retries >= maxQuickRetries
  ) {
    return result;
  }
  console.warn(`Quick retry ${retries + 1}:`, result.error);
  // 開いたままのメニューを閉じてからやり直す
  const menu = findOpenMenu();
  if (menu) {
    pressEscape(menu);
  }
  await sleep(500);
  return await retryQuickly(action, retries + 1);
}

/**
 * hasTriedBlock は、この人をブロックする操作を前に済ませたか。
 * それでもブロックされていなければ、受け付けられていない。
 */
export async function purge(
  target: Target,
  hasTriedBlock: boolean,
): Promise<Result<PurgeSuccess, PurgeError>> {
  // 非表示ボタンを押した時点でブロックしているはずなので、ふつうは確かめるだけになる
  const block = await retryQuickly(() =>
    setTargetBlockState(target, "blocked", findPostTimeoutMs)
  );
  if (block.isSuccess && block.value === "changed") {
    return hasTriedBlock
      ? failure({ kind: "BlockRejected" })
      : success({ kind: "Blocked" });
  }
  if (!block.isSuccess && !cannotBeBlocked(block.error)) {
    return block;
  }

  const reported = await retryQuickly(() => reportOnce(target));
  return reported.isSuccess
    ? success({
      kind: "Reported",
      currentId: reported.value,
      isBlocked: block.isSuccess,
    })
    : reported;
}

const cannotBeBlocked = (error: PurgeError): boolean =>
  error.kind === "Block" && error.error === "BlockMenuItemNotFound";
