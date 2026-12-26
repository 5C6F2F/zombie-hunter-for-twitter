// ポストの DOM から情報を取り出す。旧UI・新UIの両方に対応する。
// chrome.* に依存させない（tools/ の検証で実際の X の HTML に対して実行するため）。
import { User } from "../lib/user.ts";
import {
  engagementGroupSelector,
  legacyMenuButtonSelector,
  listPostSelector,
  menuButtonCandidateSelector,
  postCandidateSelector,
  tweetTextSelector,
  userNameIdSelector,
  zombieTweetSelector,
} from "./consts.ts";

export type PostAuthor = {
  /** "@" 付きのユーザーID。大文字小文字は X のリンク先に合わせる */
  readonly id: string;
  readonly name: string;
  /** ポストの URL。見つからなければ null */
  readonly url: string | null;
};

type StatusPath = {
  readonly handle: string;
  readonly statusId: string;
  readonly path: string;
};

// 末尾に /photo/1 などが付いていてもよい。編集されたポストでは、時刻のリンクが /history になる
const statusPathPattern = /^\/([A-Za-z0-9_]+)\/status\/(\d+)(?=\/|$)/;
const profilePathPattern = /^\/([A-Za-z0-9_]+)\/?$/;
const handleTextPattern = /^@[A-Za-z0-9_]+$/;

/** ユーザーIDは大文字小文字を区別しない（@Foo と @foo は同じアカウント） */
export const sameUserId = (a: string, b: string): boolean =>
  a.toLowerCase() === b.toLowerCase();

function parseStatusPath(path: string | null | undefined): StatusPath | null {
  const match = path?.match(statusPathPattern);
  return match?.[1] && match[2]
    ? { handle: match[1], statusId: match[2], path: match[0] }
    : null;
}

/** ポストの URL のパスからポスト番号を取り出す */
export const parseStatusId = (path: string): string | null =>
  parseStatusPath(path)?.statusId ?? null;

function parseProfilePath(path: string | null | undefined): string | null {
  return path?.match(profilePathPattern)?.[1] ?? null;
}

/** href 属性（相対・絶対どちらでも）から x.com 内のパスを取り出す */
function linkPath(link: HTMLAnchorElement): string | null {
  const href = link.getAttribute("href");
  if (!href) {
    return null;
  }
  try {
    // t.co など外部へのリンクは対象外
    const url = new URL(href, location.origin);
    return url.host === location.host ? url.pathname : null;
  } catch {
    return null;
  }
}

const toAbsoluteURL = (path: string): string =>
  new URL(path, location.origin).toString();

/**
 * 要素が属するポストを返す。
 * 新UIの一覧では div[role='article'][data-href] の中に article[role='none'] があるので、外側をポストとする。
 */
export function nearestPost(element: Element): HTMLElement | null {
  const candidate = element.closest<HTMLElement>(postCandidateSelector);
  if (!candidate) {
    return null;
  }
  const parent = candidate.parentElement;
  return candidate.tagName === "ARTICLE" && parent?.matches(listPostSelector)
    ? parent
    : candidate;
}

/** ページ内のポストを返す。引用ポストのように他のポストの中にあるものは含めない */
export function findPosts(root: ParentNode = document): HTMLElement[] {
  const posts = Array.from(
    root.querySelectorAll<HTMLElement>(postCandidateSelector),
  ).map((candidate) => nearestPost(candidate) ?? candidate);

  return Array.from(new Set(posts)).filter((post) => {
    const parent = post.parentElement;
    return !parent || nearestPost(parent) === null;
  });
}

/** ポスト自身の要素だけを返す（引用ポストなど、中にある別のポストの要素は除く） */
function ownElements<T extends Element>(
  post: HTMLElement,
  selector: string,
): T[] {
  return Array.from(post.querySelectorAll<T>(selector)).filter((element) =>
    nearestPost(element) === post
  );
}

/**
 * 旧UI: User-Name の中の "@ID"。
 * 表示名も "@…" の形にしている人がいるので、リンク先と一致するものを使う。
 * リンクになっていなければ、"@ID" は表示名の後に並ぶので最後のものを使う。
 */
function findLegacyHandle(post: HTMLElement): string | null {
  const userName = ownElements(post, userNameIdSelector)[0];
  if (!userName) {
    return null;
  }
  const links = Array.from(
    userName.querySelectorAll<HTMLAnchorElement>("a[href]"),
  );
  const handleTexts = Array.from(userName.querySelectorAll("span"))
    .map((span) => span.textContent?.trim() ?? "")
    .filter((text) => handleTextPattern.test(text));
  return findHandleFromLinks(links) ?? handleTexts.at(-1)?.slice(1) ?? null;
}

/**
 * プロフィールへのリンクのうち、文字列が "@ID" のものからIDを得る。
 * 旧UI・新UIとも、ポストの見出しにある "@ID" は本文中のメンションより先に出てくる。
 * 表示名を "@別人" にしていても、リンク先と一致しないものは使わない。
 */
function findHandleFromLinks(
  links: readonly HTMLAnchorElement[],
): string | null {
  for (const link of links) {
    const handle = parseProfilePath(linkPath(link));
    if (handle && sameUserId(link.textContent?.trim() ?? "", `@${handle}`)) {
      return handle;
    }
  }
  return null;
}

function findStatusPath(
  links: readonly HTMLAnchorElement[],
  handle: string,
): string | null {
  for (const link of links) {
    const status = parseStatusPath(linkPath(link));
    if (status && sameUserId(status.handle, handle)) {
      return status.path;
    }
  }
  return null;
}

function findDisplayName(
  links: readonly HTMLAnchorElement[],
  handle: string,
): string {
  for (const link of links) {
    const profile = parseProfilePath(linkPath(link));
    const text = link.textContent?.trim() ?? "";
    if (
      profile && sameUserId(profile, handle) && text.length > 0 &&
      !sameUserId(text, `@${handle}`)
    ) {
      return text;
    }
  }
  return "";
}

export function getPostAuthor(post: HTMLElement): PostAuthor | null {
  const links = ownElements<HTMLAnchorElement>(post, "a[href]");

  // 新UIの一覧は data-href にポストのパスがある
  const listStatus = parseStatusPath(post.dataset.href);
  const handle = listStatus?.handle ?? findLegacyHandle(post) ??
    findHandleFromLinks(links);

  if (!handle) {
    return null;
  }

  const statusPath = listStatus?.path ?? findStatusPath(links, handle);

  return {
    id: `@${handle}`,
    name: findDisplayName(links, handle),
    url: statusPath ? toAbsoluteURL(statusPath) : null,
  };
}

export function getPostText(post: HTMLElement): string {
  return ownElements(post, tweetTextSelector)[0]?.textContent ?? "";
}

/** ポストのメニュー（三点リーダー）を開くボタン */
export function findMenuButton(post: HTMLElement): HTMLElement | null {
  const legacy = ownElements<HTMLElement>(post, legacyMenuButtonSelector)[0];
  if (legacy) {
    return legacy;
  }
  return ownElements<HTMLElement>(post, menuButtonCandidateSelector).find(
    (button) => !button.closest(engagementGroupSelector),
  ) ?? null;
}

export const isLegacyMenuButton = (button: Element): boolean =>
  button.matches(legacyMenuButtonSelector);

/** 非表示にする要素。他のポストまで巻き込む場合はポスト自身にする */
export function getPostCell(post: HTMLElement): HTMLElement {
  const candidates = [
    post.closest<HTMLElement>(zombieTweetSelector),
    post.closest<HTMLElement>("li"),
  ];
  return candidates.find((cell) => cell && findPosts(cell).length === 1) ??
    post;
}

/**
 * ポスト番号で探す。ユーザーIDは後から変えられるが、番号は変わらない。
 * 本文中のリンクと区別するため、投稿者自身の URL になっているものだけを見る。
 */
export function findPostByStatusId(statusId: string): HTMLElement | null {
  return findPosts().find((post) => {
    const listStatus = parseStatusPath(post.dataset.href);
    if (listStatus) {
      return listStatus.statusId === statusId;
    }
    const author = getPostAuthor(post);
    return ownElements<HTMLAnchorElement>(post, "a[href]").some((link) => {
      const status = parseStatusPath(linkPath(link));
      // 新UIは投稿者のIDが分からないとき /i/status/{番号} にする
      return status?.statusId === statusId &&
        (status.handle === "i" ||
          (author !== null && sameUserId(author.id, `@${status.handle}`)));
    });
  }) ?? null;
}

export function findPostsByUserId(id: string): HTMLElement[] {
  return findPosts().filter((post) => {
    const author = getPostAuthor(post);
    return author !== null && sameUserId(author.id, id);
  });
}

export function getUserFromPost(post: HTMLElement): User | null {
  const author = getPostAuthor(post);
  return author?.url
    ? new User(author.id, author.name, getPostText(post), author.url)
    : null;
}

/** ポスト主のIDだけを返す。新UIの一覧では data-href から直接取れるので速い（非表示処理で頻繁に呼ぶ） */
export function getPostUserId(post: HTMLElement): string | null {
  const listStatus = parseStatusPath(post.dataset.href);
  return listStatus ? `@${listStatus.handle}` : getPostAuthor(post)?.id ?? null;
}
