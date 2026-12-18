import { sleep } from "../../lib/lib.ts";
import { ColorMode, Settings } from "../../lib/settings.ts";
import { ZombiesMap } from "../../lib/zombiesMap.ts";
import { saveZombiesToStorage } from "../../storage/zombieStorage.ts";
import {
  hideButtonClassName,
  iconResourcePath,
  removeMaskStyle,
} from "../consts.ts";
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
import {
  findMenuButton,
  findPosts,
  getPostAuthor,
  getUserFromPost,
  isLegacyMenuButton,
} from "../post.ts";
import { showUserPosts } from "../restore/restoreUser.ts";

const iconPath = chrome.runtime.getURL(iconResourcePath);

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

  button.addEventListener("click", async (event) => {
    event.preventDefault();
    event.stopPropagation();
    await hideAndBlock(zombies, post);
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
  zombies.add(zombie);
  await saveZombiesToStorage(zombies.values());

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

  // フォロー中のユーザーかつ、ブロックをキャンセルした場合、
  // 誤クリックだと判定しリストから削除、ツイートを再表示。
  if (isFollowingInOpenMenu() && (await cancelToBlockFollowingUser())) {
    zombies.remove(zombie.id);
    await saveZombiesToStorage(zombies.values());
    showUserPosts(zombie.id);
    await closeMenu(opened.value);
    return;
  }

  // ブロック確認画面とその周りのマスクを非表示（旧UI）
  // jsで削除すると間に合わず、画面が点滅するので追加のスタイルを適用する。
  const styleElement = document.createElement("style");
  styleElement.textContent = removeMaskStyle;
  document.head.appendChild(styleElement);

  const result = await setBlockStateFromMenu(opened.value, "blocked");

  // ブロック確認ダイアログとマスクのスタイルは元に戻しておく。
  styleElement.remove();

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
async function cancelToBlockFollowingUser(): Promise<boolean> {
  const blockItem = await waitFor(findBlockMenuItem, 1000);
  if (!blockItem || blockItem.state === "blocked") {
    return false;
  }
  click(blockItem.element);

  // ブロックを確定したら返る前にリロードされてしまう。
  // 確認画面が出て、それが消えたらキャンセルしたとしてtrueを返す。
  const shown = await waitFor(() => findConfirmButton("notBlocked"), 2000);
  if (!shown) {
    return false;
  }
  while (findConfirmButton("notBlocked")) {
    await sleep(50);
  }
  return true;
}
