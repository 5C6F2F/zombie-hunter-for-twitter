// 対象のポストを探し、そのメニューからブロック状態を変える
import { failure, Result, success } from "../lib/result.ts";
import {
  blockChangedPattern,
  blockRejectedPatterns,
  toastSelector,
} from "./consts.ts";
import { matchesAny, normalizedText, waitForChange } from "./lib.ts";
import { BlockError, BlockState, setBlockState } from "./menu.ts";
import { FindPostError, Target, waitForTargetPost } from "./target.ts";

export type TargetBlockError =
  | FindPostError
  /** 操作はできたが、受け付けられなかった（レート制限） */
  | { readonly kind: "BlockRejected" }
  | { readonly kind: "Block"; readonly error: BlockError };

const maxAttempts = 3;

// 旧UIはブロックを解除できても何も表示しない。この時間だけ待って、断られた知らせが出なければ、できたとみなす
const resultTimeoutMs = 3000;

/** 断られても X の画面はできたときと同じように進むので、画面の端に出る知らせで見分ける */
function readBlockResult(): "changed" | "rejected" | null {
  const text = Array.from(document.querySelectorAll(toastSelector))
    .map(normalizedText).join("\n");
  if (matchesAny(blockRejectedPatterns, text)) {
    return "rejected";
  }
  return blockChangedPattern.test(text) ? "changed" : null;
}

/**
 * 対象の人のブロック状態を want にする。
 * 新UIは、ページを開くとまず対象のポストだけを表示し、会話全体の用意ができると作り直す。
 * 操作の途中で作り直されると、開いていたメニューや確認画面も消えるので、ポストを探し直す。
 * 項目を押した後に作り直されたときは、探し直して既に want の状態なら、この操作で変わったものとして扱う。
 */
export async function setTargetBlockState(
  target: Target,
  want: BlockState,
  findPostTimeoutMs: number,
  attempt = 1,
  pressed = false,
): Promise<Result<"changed" | "unchanged", TargetBlockError>> {
  const post = await waitForTargetPost(target, findPostTimeoutMs);
  if (!post.isSuccess) {
    return post;
  }
  const result = await setBlockState(post.value, want);
  if (result.isSuccess) {
    if (result.value === "unchanged" && !pressed) {
      return result;
    }
    return await waitForChange(readBlockResult, resultTimeoutMs) === "rejected"
      ? failure({ kind: "BlockRejected" })
      : success("changed");
  }
  // 新UIのブロック解除には確認画面がない。断られると、状態が変わらずに知らせだけが出る
  if (
    result.error === "BlockConfirmNotFound" && readBlockResult() === "rejected"
  ) {
    return failure({ kind: "BlockRejected" });
  }
  return !post.value.isConnected && attempt < maxAttempts
    ? await setTargetBlockState(
      target,
      want,
      findPostTimeoutMs,
      attempt + 1,
      pressed || result.error === "BlockConfirmNotFound",
    )
    : failure({ kind: "Block", error: result.error });
}
