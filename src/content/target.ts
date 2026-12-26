// 処理対象のポストを探す。見つからない理由（削除済み・読み込み失敗など）も判定する。
import { failure, Result, success } from "../lib/result.ts";
import {
  engagementGroupSelector,
  loadErrorPatterns,
  loadingSelector,
  pageContentSelectors,
  unavailablePatterns,
  vagueUnavailablePattern,
} from "./consts.ts";
import { isTabHidden, matchesAny, waitFor, waitForChange } from "./lib.ts";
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
  /** ページは表示されているが対象が見つからない */
  | {
    readonly kind: "PostNotFound";
    readonly postsOnPage: number;
    /** ほかのポストは読み取れている。false なら、X の画面が変わったか、表示の途中で止まっている */
    readonly isOnlyTargetMissing: boolean;
  };

type PageState = "unavailable" | "loadError";

const menuButtonTimeoutMs = 3000;

const stateCheckIntervalMs = 1000;
// 対象が他のポストより遅れて表示されることがあるので、同じ状態がこの時間続いてから判断する
const stateSettleMs = 2000;

const isReadablePost = (post: HTMLElement): boolean =>
  getPostAuthor(post) !== null;

const findTargetPost = ({ userId, statusId }: Target): HTMLElement | null =>
  statusId === null
    ? findPostsByUserId(userId)[0] ?? null
    : findPostByStatusId(statusId);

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
  !isReadablePost(post) &&
  (findMenuButton(post) !== null ||
    post.querySelector(engagementGroupSelector) !== null);

function detectPageState(): PageState | null {
  const posts = findPosts();
  const readablePosts = posts.filter(isReadablePost);
  // ポストの本文に同じ文言が書かれていることがあるので除く
  const text = readablePosts.reduce(
    (rest, post) => rest.replace(post.innerText, ""),
    findPageContent()?.innerText ?? "",
  );

  // 理由のない「表示できません」は同じスレッドの別の人のものかもしれないので、他のポストがなければ対象のものとみなす
  const isUnavailable = matchesAny(unavailablePatterns, text) ||
    (readablePosts.length === 0 && vagueUnavailablePattern.test(text));
  // 描画の途中で止まっているだけかもしれないので、背面のタブでは対象が消えたとは判断しない
  if (isUnavailable && !posts.some(isUnreadablePost) && !isTabHidden()) {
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
    // 旧UIは、ポストを表示してから少し遅れて、メニューを開くボタンを付けることがある
    await waitForChange(() => findMenuButton(found), menuButtonTimeoutMs);
    return success(found);
  }
  if (found === "unavailable") {
    return failure({ kind: "PostUnavailable" });
  }
  const posts = findPosts();
  const hasReadablePost = posts.some(isReadablePost);
  // 何も表示されていないか、読み込み中のままなのは、読み込みの失敗。対象が消えたとはみなさない
  const content = findPageContent();
  if (
    found === "loadError" || !content?.innerText.trim() ||
    (!hasReadablePost && content.querySelector(loadingSelector) !== null)
  ) {
    return failure({ kind: "PageNotLoaded" });
  }
  return failure({
    kind: "PostNotFound",
    postsOnPage: posts.length,
    isOnlyTargetMissing: !isTabHidden() && hasReadablePost,
  });
}
