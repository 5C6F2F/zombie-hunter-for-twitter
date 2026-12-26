// ポストのメニュー（三点リーダー）と確認ダイアログの操作
import { failure, Result, success } from "../lib/result.ts";
import { sleep } from "../lib/lib.ts";
import {
  blockButtonSelector,
  blockKeyWordPattern,
  confirmBlockButtonSelector,
  dialogSelector,
  menuItemSelector,
  openMenuSelector,
  reportButtonSelector,
  reportKeyWordPattern,
  unblockKeyWordPattern,
  unfollowKeyWordPattern,
} from "./consts.ts";
import {
  click,
  isDisabled,
  isShown,
  normalizedText,
  press,
  pressEscape,
  waitForChange,
} from "./lib.ts";
import { withHiddenConfirm } from "./overlay.ts";
import { findMenuButton, isLegacyMenuButton } from "./post.ts";

// 項目の読み込みには通信が要ることがある
const menuItemsTimeoutMs = 5000;

export type OpenedMenu = {
  readonly button: HTMLElement;
  readonly menu: HTMLElement;
};

export type MenuError = "MenuButtonNotFound" | "MenuNotOpened";

export type BlockState = "notBlocked" | "blocked";

export type BlockMenuItem = {
  readonly element: HTMLElement;
  readonly state: BlockState;
};

export function findOpenMenu(): HTMLElement | null {
  return Array.from(document.querySelectorAll<HTMLElement>(openMenuSelector))
    .filter(isShown)
    .at(-1) ?? null;
}

/**
 * 開いたメニューに項目が表示されるのを待つ。表示される前に閉じたら null。
 * 新UIは、ページを開いて最初の1回は空のメニューを先に出し、項目を後から読み込む。
 */
async function waitForMenuItems(): Promise<HTMLElement | null> {
  const found = await waitForChange<HTMLElement | "closed">(() => {
    const menu = findOpenMenu();
    if (!menu) {
      return "closed";
    }
    return menu.querySelector(menuItemSelector) ? menu : null;
  }, menuItemsTimeoutMs);
  return found === "closed" ? null : found;
}

export async function openPostMenu(
  post: HTMLElement,
): Promise<Result<OpenedMenu, MenuError>> {
  const button = findMenuButton(post);
  return button ? await openMenuWith(button) : failure("MenuButtonNotFound");
}

async function openMenuWith(
  button: HTMLElement,
): Promise<Result<OpenedMenu, MenuError>> {
  // 描画が間に合わず開かないことがあるので2回まで試す
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt === 0 && isLegacyMenuButton(button)) {
      click(button);
    } else {
      await press(button, () => findOpenMenu() !== null);
    }
    if (await waitForChange(findOpenMenu, 1500)) {
      const menu = await waitForMenuItems();
      if (menu) {
        return success({ button, menu });
      }
      break;
    }
  }
  await closeMenu({ button });
  return failure("MenuNotOpened");
}

export async function closeMenu(
  { button }: Pick<OpenedMenu, "button">,
): Promise<void> {
  const menu = findOpenMenu();
  if (!menu) {
    return;
  }
  pressEscape(menu);
  const closed = await waitForChange(
    () => findOpenMenu() === null || null,
    200,
  );
  if (!closed) {
    click(button);
  }
}

function menuItems(): HTMLElement[] {
  const menu = findOpenMenu();
  return menu
    ? Array.from(menu.querySelectorAll<HTMLElement>(menuItemSelector))
    : [];
}

/**
 * 項目の文言。"@ID" は除く。
 * 除かないと、IDに report や block が入っている人の「@…Reportさんのブロックを解除」などを報告の項目と取り違える。
 */
const menuItemLabel = (item: Element): string =>
  normalizedText(item).replace(/@[A-Za-z0-9_]+/g, "");

const findMenuItem = (pattern: RegExp): HTMLElement | null =>
  menuItems().find((item) => pattern.test(menuItemLabel(item))) ?? null;

/** 「ブロック」または「ブロック解除」の項目。旧UIはどちらも data-testid='block' */
export function findBlockMenuItem(): BlockMenuItem | null {
  const element = document.querySelector<HTMLElement>(blockButtonSelector) ??
    findMenuItem(blockKeyWordPattern);
  if (!element) {
    return null;
  }
  return {
    element,
    state: unblockKeyWordPattern.test(menuItemLabel(element))
      ? "blocked"
      : "notBlocked",
  };
}

export const findReportMenuItem = (): HTMLElement | null =>
  document.querySelector<HTMLElement>(reportButtonSelector) ??
    findMenuItem(reportKeyWordPattern);

/** メニューに「フォロー解除」があればフォロー中 */
export const isFollowingInOpenMenu = (): boolean =>
  findMenuItem(unfollowKeyWordPattern) !== null;

/** 確認ダイアログでブロック（解除）を確定するボタン */
export function findConfirmButton(state: BlockState): HTMLElement | null {
  const legacy = document.querySelector<HTMLElement>(
    confirmBlockButtonSelector,
  );
  if (legacy) {
    return legacy;
  }
  const dialog = Array.from(document.querySelectorAll(dialogSelector))
    .filter(isShown)
    .at(-1);
  if (!dialog) {
    return null;
  }
  const matches = (text: string): boolean =>
    state === "blocked"
      ? unblockKeyWordPattern.test(text)
      : blockKeyWordPattern.test(text) && !unblockKeyWordPattern.test(text);
  return Array.from(dialog.querySelectorAll<HTMLElement>("button")).find(
    (button) => !isDisabled(button) && matches(normalizedText(button)),
  ) ?? null;
}

export type BlockError =
  | MenuError
  | "BlockMenuItemNotFound"
  | "BlockConfirmNotFound";

/**
 * 開いているメニューから、ブロック状態を want にする。
 * 既に want の状態なら何もせずメニューを閉じる。
 */
export async function setBlockStateFromMenu(
  opened: OpenedMenu,
  want: BlockState,
): Promise<Result<"changed" | "unchanged", BlockError>> {
  const item = await waitForChange(findBlockMenuItem, 1500);
  if (!item) {
    await closeMenu(opened);
    return failure("BlockMenuItemNotFound");
  }
  if (item.state === want) {
    await closeMenu(opened);
    return success("unchanged");
  }

  const confirmed = await withHiddenConfirm(async () => {
    click(item.element);
    const confirm = await waitForChange(
      () => findConfirmButton(item.state),
      2000,
    );
    if (confirm) {
      click(confirm);
    }
    return confirm !== null;
  });
  if (confirmed) {
    return success("changed");
  }
  // 新UIのブロック解除は確認画面を出さずにすぐ切り替わる。メニューを開き直して確かめる
  return await readBlockState(opened.button) === want
    ? success("changed")
    : failure("BlockConfirmNotFound");
}

/** メニューを開き直して、いまのブロック状態を読む */
async function readBlockState(button: HTMLElement): Promise<BlockState | null> {
  if (!button.isConnected) {
    return null;
  }
  await closeMenu({ button });
  await sleep(300);
  const opened = await openMenuWith(button);
  if (!opened.isSuccess) {
    return null;
  }
  const item = await waitForChange(findBlockMenuItem, 1500);
  await closeMenu(opened.value);
  return item?.state ?? null;
}

export async function setBlockState(
  post: HTMLElement,
  want: BlockState,
): Promise<Result<"changed" | "unchanged", BlockError>> {
  const opened = await openPostMenu(post);
  return opened.isSuccess
    ? await setBlockStateFromMenu(opened.value, want)
    : opened;
}
