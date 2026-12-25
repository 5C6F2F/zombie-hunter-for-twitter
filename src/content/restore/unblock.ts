import { Result, success } from "../../lib/result.ts";
import { Target } from "../target.ts";
import { setTargetBlockState, TargetBlockError } from "../targetBlock.ts";

export type UnblockError = TargetBlockError;

/**
 * 対象のポストのメニューからブロックを解除する。
 * ブロックしていなければ何もしない（以前はブロック／解除を区別せずに押していたため、逆にブロックしてしまうことがあった）。
 */
export async function unblock(
  target: Target,
): Promise<Result<"Unblocked" | "NotBlocked", UnblockError>> {
  const result = await setTargetBlockState(target, "notBlocked", 15000);
  return result.isSuccess
    ? success(result.value === "changed" ? "Unblocked" : "NotBlocked")
    : result;
}
