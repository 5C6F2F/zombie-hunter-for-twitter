// 処理対象のポストを探す。見つからない理由（削除済み・読み込み失敗など）も判定する。
import { failure, Result, success } from "../lib/result.ts";
import {
  engagementGroupSelector,
  loadErrorPatterns,
  pageContentSelectors,
  unavailablePatterns,
  vagueUnavailablePattern,
} from "./consts.ts";
import { waitFor } from "./lib.ts";
import {
  findMenuButton,
  findPostByStatusId,
  findPosts,
  findPostsByUserId,
  getPostAuthor,
} from "./post.ts";

/** 処理対象。ユーザーIDは登録した後に変更されていることがあるので、ポストは番号で探す */
export type Target = {
  readonly userId: string;
  /** 登録されている URL がポストのものでなければ null */
  readonly statusId: string | null;
};

export type FindPostError =
  /** ポストの削除、アカウントの凍結・削除などで表示できない */
  | { readonly kind: "PostUnavailable" }
  /** 連続アクセスによる制限などでページを読み込めていない */
  | { readonly kind: "PageNotLoaded" }
  /** ページは表示されているが対象が見つからない（X の画面が変わった可能性） */
  | { readonly kind: "PostNotFound"; readonly postsOnPage: number };

type PageState = "unavailable" | "loadError";

const stateCheckIntervalMs = 1000;
// 対象が他のポストより遅れて表示されることがあるので、同じ状態がこの時間続いてから判断する
const stateSettleMs = 2000;

const findTargetPost = ({ userId, statusId }: Target): HTMLElement | null =>
  statusId === null
    ? findPostsByUserId(userId)[0] ?? null
    : findPostByStatusId(statusId);

const matchesAny = (patterns: readonly RegExp[], text: string): boolean =>
  patterns.some((pattern) => pattern.test(text));

function findPageContent(): HTMLElement | null {
  for (const selector of pageContentSelectors) {
    const element = document.querySelector<HTMLElement>(selector);
    if (element) {
      return element;
    }
  }
  return null;
}

/** 投稿者を読み取れないがボタンは付いているもの。「表示できません」の枠ではなく、解析できていないポスト */
const isUnreadablePost = (post: HTMLElement): boolean =>
  getPostAuthor(post) === null &&
  (findMenuButton(post) !== null ||
    post.querySelector(engagementGroupSelector) !== null);

function detectPageState(): PageState | null {
  const posts = findPosts();
  const readablePosts = posts.filter((post) => getPostAuthor(post) !== null);
  // ポストの本文に同じ文言が書かれていることがあるので除く
  const text = readablePosts.reduce(
    (rest, post) => rest.replace(post.innerText, ""),
    findPageContent()?.innerText ?? "",
  );

  // 理由のない「表示できません」は同じスレッドの別の人のものかもしれないので、他のポストがなければ対象のものとみなす
  const isUnavailable = matchesAny(unavailablePatterns, text) ||
    (readablePosts.length === 0 && vagueUnavailablePattern.test(text));
  // 背面のタブでは X の描画が途中で止まることがあるので、対象が消えたとは判断しない
  if (
    isUnavailable && !posts.some(isUnreadablePost) &&
    document.visibilityState === "visible"
  ) {
    return "unavailable";
  }
  return matchesAny(loadErrorPatterns, text) ? "loadError" : null;
}

/** 同じ状態が stateSettleMs 続いたら返す関数を作る */
function createPageStateWatcher(): () => PageState | null {
  let checkedAt = 0;
  let current: { readonly state: PageState | null; readonly since: number } = {
    state: null,
    since: 0,
  };
  return () => {
    const now = Date.now();
    // innerText はレイアウト計算を伴うので間隔を空けて調べる
    if (now - checkedAt < stateCheckIntervalMs) {
      return null;
    }
    checkedAt = now;
    const state = detectPageState();
    if (state !== current.state) {
      current = { state, since: now };
    }
    return now - current.since >= stateSettleMs ? state : null;
  };
}

export async function waitForTargetPost(
  target: Target,
  timeoutMs: number,
): Promise<Result<HTMLElement, FindPostError>> {
  const watchPageState = createPageStateWatcher();
  const found = await waitFor<HTMLElement | PageState>(
    () => findTargetPost(target) ?? watchPageState(),
    timeoutMs,
    200,
  );

  if (found instanceof HTMLElement) {
    return success(found);
  }
  if (found === "unavailable") {
    return failure({ kind: "PostUnavailable" });
  }
  // 何も表示されていないのは読み込みの失敗。対象が消えたとはみなさない
  if (
    found === "loadError" || !findPageContent()?.innerText.trim()
  ) {
    return failure({ kind: "PageNotLoaded" });
  }
  return failure({ kind: "PostNotFound", postsOnPage: findPosts().length });
}
