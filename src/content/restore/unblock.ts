import { failure, Result, success } from "../../lib/result.ts";
import { BlockError, setBlockState } from "../menu.ts";
import { FindPostError, waitForUserPost } from "../target.ts";

export type UnblockError = FindPostError | { readonly kind: BlockError };

/**
 * 対象のポストのメニューからブロックを解除する。
 * ブロックしていなければ何もしない（以前はブロック／解除を区別せずに押していたため、逆にブロックしてしまうことがあった）。
 */
export async function unblock(
  id: string,
): Promise<Result<"Unblocked" | "NotBlocked", UnblockError>> {
  const post = await waitForUserPost(id, 15000);
  if (!post.isSuccess) {
    return post;
  }

  const result = await setBlockState(post.value, "notBlocked");
  if (!result.isSuccess) {
    return failure({ kind: result.error });
  }
  return success(result.value === "changed" ? "Unblocked" : "NotBlocked");
}
