// tools/dom_check.py 用: post.ts の関数をページの globalThis に出す
import {
  findMenuButton,
  findPosts,
  getPostAuthor,
  getPostCell,
  getPostText,
  getPostUserId,
} from "../../src/content/post.ts";

type ProbeResult = {
  readonly dataHref: string | null;
  readonly id: string | null;
  readonly fastId: string | null;
  readonly name: string | null;
  readonly url: string | null;
  readonly text: string;
  readonly menuButton: string | null;
  readonly cell: string;
};

const describe = (element: Element | null): string | null =>
  element
    ? `${element.tagName.toLowerCase()}[aria-label=${
      element.getAttribute("aria-label") ?? ""
    }]`
    : null;

(globalThis as unknown as { zhProbe: () => ProbeResult[] }).zhProbe = () =>
  findPosts().map((post) => {
    const author = getPostAuthor(post);
    return {
      dataHref: post.getAttribute("data-href"),
      id: author?.id ?? null,
      fastId: getPostUserId(post),
      name: author?.name ?? null,
      url: author?.url ?? null,
      text: getPostText(post).slice(0, 30),
      menuButton: describe(findMenuButton(post)),
      cell: getPostCell(post).tagName.toLowerCase(),
    };
  });
