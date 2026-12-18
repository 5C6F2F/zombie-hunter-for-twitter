// 処理対象のポストを探す。見つからない理由（削除済み・読み込み失敗など）も判定する。
import { failure, Result, success } from "../lib/result.ts";
import { loadErrorKeyWords, unavailableKeyWords } from "./consts.ts";
import { waitFor } from "./lib.ts";
import { findPosts, findPostsByUserId } from "./post.ts";

export type FindPostError =
  /** ポストの削除、アカウントの凍結・削除などで表示できない */
  | { readonly kind: "PostUnavailable" }
  /** 連続アクセスによる制限などでページを読み込めていない */
  | { readonly kind: "PageNotLoaded" }
  /** ポストは表示されているが対象が見つからない（X の画面が変わった可能性） */
  | { readonly kind: "PostNotFound"; readonly postsOnPage: number };

type PageState = "unavailable" | "loadError";

const pageText = (): string =>
  (document.querySelector("main") ?? document.body)?.innerText ?? "";

function detectPageState(): PageState | null {
  const text = pageText();
  if (loadErrorKeyWords.some((word) => text.includes(word))) {
    return "loadError";
  }
  if (unavailableKeyWords.some((word) => text.includes(word))) {
    return "unavailable";
  }
  return null;
}

export async function waitForUserPost(
  id: string,
  timeoutMs: number,
): Promise<Result<HTMLElement, FindPostError>> {
  let lastStateCheck = 0;
  const found = await waitFor<HTMLElement | PageState>(
    () => {
      const post = findPostsByUserId(id)[0];
      if (post) {
        return post;
      }
      // innerText はレイアウト計算を伴うので1秒に1回だけ調べる
      if (Date.now() - lastStateCheck < 1000) {
        return null;
      }
      lastStateCheck = Date.now();
      return detectPageState();
    },
    timeoutMs,
    200,
  );

  if (found instanceof HTMLElement) {
    return success(found);
  }
  if (found === "unavailable") {
    return failure({ kind: "PostUnavailable" });
  }
  if (found === "loadError") {
    return failure({ kind: "PageNotLoaded" });
  }

  const postsOnPage = findPosts().length;
  if (postsOnPage > 0) {
    return failure({ kind: "PostNotFound", postsOnPage });
  }
  // ポストが1つもなく、ページに何か表示されているなら表示できないポスト（文言が想定外の場合）
  return pageText().trim().length > 0
    ? failure({ kind: "PostUnavailable" })
    : failure({ kind: "PageNotLoaded" });
}
