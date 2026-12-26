// 普段のブラウザの DevTools コンソールに貼り付けて使う確認用スクリプト（tools/console_probe.py で作る）。
// 拡張機能と同じ関数で X の画面を調べる。メニューや報告画面は開いて記録し、閉じるだけで送信しない。
import { sleep } from "../../src/lib/lib.ts";
import {
  isDisabled,
  isShown,
  normalizedText,
  pressEscape,
  waitFor,
} from "../../src/content/lib.ts";
import {
  closeMenu,
  findBlockMenuItem,
  findConfirmButton,
  findOpenMenu,
  findReportMenuItem,
  isFollowingInOpenMenu,
  openPostMenu,
} from "../../src/content/menu.ts";
import {
  findMenuButton,
  findPostByStatusId,
  findPosts,
  getPostAuthor,
  getPostCell,
  parseStatusId,
  sameUserId,
} from "../../src/content/post.ts";
import {
  detectReportScreen,
  findEnabledNextButton,
  pickSpamOption,
} from "../../src/content/purge/report.ts";
import { dialogSelector } from "../../src/content/consts.ts";

type Dump = { readonly [key: string]: unknown };

const describe = (element: Element | null): Dump | null =>
  element
    ? {
      tag: element.tagName.toLowerCase(),
      role: element.getAttribute("role"),
      testid: element.getAttribute("data-testid"),
      slot: element.getAttribute("data-slot"),
      ariaLabel: element.getAttribute("aria-label"),
      ariaChecked: element.getAttribute("aria-checked"),
      disabled: isDisabled(element),
      text: normalizedText(element).slice(0, 80),
    }
    : null;

/** 要素の中の操作できそうな要素を列挙する（セレクタを決めるための記録） */
const dumpInteractive = (root: Element): Dump[] =>
  Array.from(
    root.querySelectorAll(
      "button, a[href], [role], input, label, textarea, [data-testid]",
    ),
  ).filter(isShown).slice(0, 80).map((e) => describe(e) ?? {});

/** user を省略すると、ポストのページではそのポスト（拡張機能と同じく番号で探す）、それ以外では先頭のポスト */
function findTargetPost(user: string | undefined): HTMLElement | null {
  const statusId = parseStatusId(location.pathname);
  if (!user && statusId) {
    return findPostByStatusId(statusId);
  }
  const posts = findPosts();
  return user
    ? posts.find((p) => {
      const author = getPostAuthor(p);
      return author !== null && sameUserId(author.id, user);
    }) ?? null
    : posts[0] ?? null;
}

const topDialog = (): Element | null =>
  Array.from(document.querySelectorAll(dialogSelector)).filter(isShown).at(
    -1,
  ) ??
    null;

function save(result: Dump): Dump {
  const json = JSON.stringify(result, null, 1);
  (globalThis as unknown as { zhLast: string }).zhLast = json;
  console.log(json);
  console.log(
    "%c↑ copy(zhLast) と入力するとコピーできます",
    "font-weight:bold",
  );
  return result;
}

function summary(): Dump {
  const posts = findPosts();
  return {
    url: location.href,
    newUI: document.documentElement.hasAttribute("data-app-env"),
    posts: posts.length,
    hideButtons: document.querySelectorAll("img.hide-button").length,
    firstPosts: posts.slice(0, 6).map((post) => ({
      author: getPostAuthor(post),
      menuButton: describe(findMenuButton(post)),
      cell: getPostCell(post).tagName.toLowerCase(),
      hasHideButton: post.querySelector("img.hide-button") !== null,
    })),
  };
}

async function menu(user?: string): Promise<Dump> {
  const post = findTargetPost(user);
  if (!post) return save({ error: "post not found", user });
  const opened = await openPostMenu(post);
  if (!opened.isSuccess) {
    return save({ error: opened.error, author: getPostAuthor(post) });
  }
  const blockItem = findBlockMenuItem();
  const result = {
    author: getPostAuthor(post),
    menu: describe(opened.value.menu),
    items: dumpInteractive(opened.value.menu),
    blockItem: blockItem
      ? { ...describe(blockItem.element), state: blockItem.state }
      : null,
    reportItem: describe(findReportMenuItem()),
    following: isFollowingInOpenMenu(),
  };
  await closeMenu(opened.value);
  await sleep(300);
  return save({ ...result, closed: findOpenMenu() === null });
}

/**
 * 報告画面を開いて記録し、送信せずに閉じる。
 * selectSpam: true ならスパムを選んで「次へ」が押せる状態になるかまで確かめる（「次へ」は押さない）。
 */
async function report(
  user?: string,
  options: { readonly selectSpam?: boolean } = {},
): Promise<Dump> {
  const post = findTargetPost(user);
  if (!post) return save({ error: "post not found", user });
  const opened = await openPostMenu(post);
  if (!opened.isSuccess) return save({ error: opened.error });
  const item = findReportMenuItem();
  if (!item) {
    await closeMenu(opened.value);
    return save({ error: "report item not found" });
  }
  item.click();
  await waitFor(
    () => detectReportScreen().kind === "ChooseReason" || null,
    5000,
  );
  await sleep(1000);
  const screen = detectReportScreen();
  const dialog = topDialog();
  const spam = screen.kind === "ChooseReason"
    ? pickSpamOption(screen.options)
    : null;
  let nextAfterSelect: Dump | null = null;
  if (options.selectSpam && spam) {
    spam.click();
    nextAfterSelect = describe(await waitFor(findEnabledNextButton, 2000));
  }
  const result = {
    author: getPostAuthor(post),
    screen: screen.kind,
    reasons: screen.kind === "ChooseReason" ? screen.options.map(describe) : [],
    spamOption: describe(spam),
    nextAfterSelect,
    dialog: describe(dialog),
    dialogItems: dialog
      ? dumpInteractive(dialog)
      : dumpInteractive(document.body).slice(-40),
  };
  pressEscape(dialog ?? document);
  await sleep(800);
  return save({ ...result, closed: topDialog() === null });
}

/**
 * ブロックの確認画面を開いて記録し、キャンセルする。確認画面なしでブロックされる可能性もあるので、ゾンビのポストにだけ使う。
 * ブロック済みの人は、新UIでは確認画面を出さずに解除されるので調べない。
 */
async function block(user: string): Promise<Dump> {
  if (!user) {
    return save({
      error: "ユーザーIDを指定してください（例: zh.block('@zombie')）",
    });
  }
  const post = findTargetPost(user);
  if (!post) return save({ error: "post not found", user });
  const opened = await openPostMenu(post);
  if (!opened.isSuccess) return save({ error: opened.error });
  const item = findBlockMenuItem();
  if (!item) {
    await closeMenu(opened.value);
    return save({ error: "block item not found" });
  }
  if (item.state === "blocked") {
    await closeMenu(opened.value);
    return save({ error: "ブロック済みなので調べません", user });
  }
  item.element.click();
  const confirm = await waitFor(() => findConfirmButton(item.state), 3000);
  const dialog = topDialog();
  const result = {
    state: item.state,
    confirmButton: describe(confirm),
    dialog: describe(dialog),
    dialogItems: dialog ? dumpInteractive(dialog) : [],
  };
  const cancel = dialog
    ? Array.from(dialog.querySelectorAll<HTMLElement>("button")).find((b) =>
      /キャンセル|cancel/i.test(normalizedText(b))
    )
    : undefined;
  if (cancel) cancel.click();
  else pressEscape(dialog ?? document);
  await sleep(800);
  return save({
    ...result,
    canceled: Boolean(cancel),
    closed: topDialog() === null,
  });
}

(globalThis as unknown as { zh: unknown }).zh = {
  summary: () => save(summary()),
  menu,
  report,
  block,
};

// 貼り付けたら、ページの概要と対象のポストのメニューを調べる
(async () => {
  const pageSummary = summary();
  const menuResult = await menu();
  save({ summary: pageSummary, menu: menuResult });
  console.log(
    "%c続けて: await zh.report() で報告画面（送信しない）、await zh.report(undefined, { selectSpam: true }) でスパム選択まで",
    "font-weight:bold",
  );
})();
