import { sleep } from "../../lib/lib.ts";
import { ColorMode, Settings } from "../../lib/settings.ts";
import { ZombiesMap } from "../../lib/zombiesMap.ts";
import {
  addZombieToStorage,
  removeZombieFromStorage,
} from "../../storage/zombieStorage.ts";
import { hideButtonClassName, iconResourcePath } from "../consts.ts";
import { hideZombies } from "../hideZombies.ts";
import { click, waitFor } from "../lib.ts";
import {
  closeMenu,
  findBlockMenuItem,
  findConfirmButton,
  isFollowingInOpenMenu,
  openPostMenu,
  setBlockStateFromMenu,
} from "../menu.ts";
import { describeBlockError } from "../purge/errors.ts";
import { showNotification } from "../notification.ts";
import { withHiddenMenu } from "../overlay.ts";
import {
  findMenuButton,
  findPosts,
  getPostAuthor,
  getUserFromPost,
  isLegacyMenuButton,
} from "../post.ts";
import { showUserPosts } from "../restore/restoreUser.ts";

const iconPath = chrome.runtime.getURL(iconResourcePath);

/**
 * 渡した処理を1つずつ順番に実行する関数を作る。
 * 同じ対象の処理が終わるまでは、その対象を受け付けない（ダブルクリックで2回処理しないため）。
 */
function createSerialRunner<Target>(): (
  target: Target,
  task: () => Promise<void>,
) => void {
  const pending = new Set<Target>();
  let last: Promise<void> = Promise.resolve();
  return (target, task) => {
    if (pending.has(target)) {
      return;
    }
    pending.add(target);
    last = last.then(task).catch((error: unknown) => {
      console.error("[Zombie Hunter for Twitter]", error);
      showNotification(`処理に失敗しました: ${String(error)}`, "error");
    }).finally(() => {
      pending.delete(target);
    });
  };
}

// メニューと確認画面は同時に1人分しか操作できないので、続けて押されたら前の人が終わるのを待つ
const runInOrder = createSerialRunner<HTMLElement>();

export function addZombieButtons(zombies: ZombiesMap, settings: Settings) {
  for (const post of findPosts()) {
    if (post.getElementsByClassName(hideButtonClassName).length > 0) {
      continue;
    }

    const menuButton = findMenuButton(post);
    // おすすめユーザー等、ポストではないものには付けない
    if (!menuButton?.parentElement || !getPostAuthor(post)?.url) {
      continue;
    }

    const hideButton = createButton(zombies, post, settings);

    if (isLegacyMenuButton(menuButton)) {
      // hideButtonがabsoluteなので親のhideButtonDomはrelativeに。
      const hideButtonDom = menuButton.parentElement;
      hideButtonDom.style.position = "relative";
      hideButtonDom.prepend(createLegacyContainer(hideButton));
    } else {
      // 新UIはメニューボタンと同じ横並びの中に置く
      setInlineStyle(hideButton);
      menuButton.before(hideButton);
    }
  }
}

function createButton(
  zombies: ZombiesMap,
  post: HTMLElement,
  settings: Settings,
): HTMLImageElement {
  const hideButton = document.createElement("img");
  hideButton.src = iconPath;
  hideButton.className = hideButtonClassName;
  hideButton.title = "非表示";
  // 新UIは、ボタンではない場所を押すとポストを開く準備（通信）を始める
  hideButton.setAttribute("role", "button");
  setEventListener(hideButton, zombies, post, settings);
  return hideButton;
}

function createLegacyContainer(hideButton: HTMLImageElement): HTMLDivElement {
  setLegacyStyle(hideButton);

  const container = document.createElement("div");
  container.style.display = "flex";

  // ボタンはabsoluteなので左の要素と被らないように幅を確保
  const allocateWidthElement = document.createElement("div");
  allocateWidthElement.style.width = "35px";

  container.appendChild(hideButton);
  container.appendChild(allocateWidthElement);

  return container;
}

function setLegacyStyle(button: HTMLImageElement) {
  button.style.transform = "translateY(-2px)";
  button.style.borderRadius = "16px";
  button.style.height = "29px";
  button.style.padding = "2px";
  button.style.marginRight = "6px";
  button.style.cursor = "pointer";
  button.style.opacity = "0.60";
  button.style.position = "absolute";
  button.style.right = "16px";
  button.style.top = "-6px";
}

function setInlineStyle(button: HTMLImageElement) {
  button.style.display = "block";
  button.style.flexShrink = "0";
  button.style.boxSizing = "content-box";
  button.style.height = "24px";
  button.style.padding = "4px";
  button.style.borderRadius = "9999px";
  button.style.cursor = "pointer";
  button.style.opacity = "0.60";
}

function setEventListener(
  button: HTMLImageElement,
  zombies: ZombiesMap,
  post: HTMLElement,
  settings: Settings,
) {
  button.addEventListener("mouseover", () => {
    if (settings.getColorMode === ColorMode.Light) {
      button.style.backgroundColor = "#fcdcde";
    } else {
      button.style.backgroundColor = "#f4212f59";
    }
    button.style.transition = "background-color 0.3s";
  });

  button.addEventListener("mouseleave", () => {
    button.style.background = "none";
  });

  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    runInOrder(post, () => withHiddenMenu(() => hideAndBlock(zombies, post)));
  });
}

async function hideAndBlock(zombies: ZombiesMap, post: HTMLElement) {
  const zombie = getUserFromPost(post);

  if (!zombie) {
    showNotification("ポストの情報を取得できませんでした", "error");
    return;
  }

  // フォロー中の人をブロックするとzombiesに追加する前にリロードされてしまうので、
  // 事前に追加したうえでキャンセルした際に削除する。
  // zombiesにだけある人はポップアップで削除されたとみなされるので、保存を終えてから追加する。
  await addZombieToStorage(zombie);
  zombies.add(zombie);

  const opened = await openPostMenu(post);
  if (!opened.isSuccess) {
    showNotification(
      `リストに追加しましたが、ブロックできませんでした: ${
        describeBlockError(opened.error)
      }`,
      "error",
    );
    hideZombies(zombies);
    return;
  }

  if (isFollowingInOpenMenu()) {
    switch (await askToBlockFollowingUser()) {
      case "Confirmed":
        hideZombies(zombies);
        return;
      case "Cancelled":
        // 誤クリックだと判定しリストから削除、ツイートを再表示。
        zombies.remove(zombie.id);
        await removeZombieFromStorage(zombie.id);
        showUserPosts(zombie.id);
        await closeMenu(opened.value);
        return;
      case "NotShown":
        break;
    }
  }

  const result = await setBlockStateFromMenu(opened.value, "blocked");

  if (!result.isSuccess) {
    showNotification(
      `リストに追加しましたが、ブロックできませんでした: ${
        describeBlockError(result.error)
      }`,
      "error",
    );
  }

  hideZombies(zombies);
}

/** フォロー中の人はブロックの確認画面を出し、ユーザー自身に選んでもらう */
async function askToBlockFollowingUser(): Promise<
  "Confirmed" | "Cancelled" | "NotShown"
> {
  const blockItem = await waitFor(findBlockMenuItem, 1000);
  if (!blockItem || blockItem.state === "blocked") {
    return "NotShown";
  }
  click(blockItem.element);

  const shown = await waitFor(() => findConfirmButton("notBlocked"), 2000);
  if (!shown) {
    return "NotShown";
  }
  return await waitForConfirmClosed() ? "Confirmed" : "Cancelled";
}

/**
 * 確認画面が消えるまで待ち、「ブロック」が押されていたら true を返す。
 * 旧UIは確定するとリロードされるが、新UIはされないので、消えただけではキャンセルとみなせない。
 */
async function waitForConfirmClosed(): Promise<boolean> {
  let confirmed = false;
  const onClick = ({ target }: MouseEvent): void => {
    if (
      target instanceof Node &&
      findConfirmButton("notBlocked")?.contains(target)
    ) {
      confirmed = true;
    }
  };
  document.addEventListener("click", onClick, { capture: true });
  try {
    while (findConfirmButton("notBlocked")) {
      await sleep(50);
    }
    return confirmed;
  } finally {
    document.removeEventListener("click", onClick, { capture: true });
  }
}
