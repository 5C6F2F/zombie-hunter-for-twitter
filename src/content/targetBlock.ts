// 対象のポストを探し、そのメニューからブロック状態を変える
import { failure, Result, success } from "../lib/result.ts";
import { BlockError, BlockState, setBlockState } from "./menu.ts";
import { FindPostError, Target, waitForTargetPost } from "./target.ts";

export type TargetBlockError = FindPostError | { readonly kind: BlockError };

const maxAttempts = 3;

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
    return pressed ? success("changed") : result;
  }
  return !post.value.isConnected && attempt < maxAttempts
    ? await setTargetBlockState(
      target,
      want,
      findPostTimeoutMs,
      attempt + 1,
      pressed || result.error === "BlockConfirmNotFound",
    )
    : failure({ kind: result.error });
}
