import { ColorMode, Settings } from "../../lib/settings.ts";
import { hideButtonClassName, iconResourcePath } from "../consts.ts";
import {
  findMenuButton,
  findPosts,
  getPostAuthor,
  isLegacyMenuButton,
} from "../post.ts";

const iconPath = chrome.runtime.getURL(iconResourcePath);

/** 押したときの処理は pointer.ts にある */
export function addZombieButtons(settings: Settings) {
  for (const post of findPosts()) {
    if (post.getElementsByClassName(hideButtonClassName).length > 0) {
      continue;
    }

    const menuButton = findMenuButton(post);
    // おすすめユーザー等、ポストではないものには付けない
    if (!menuButton?.parentElement || !getPostAuthor(post)?.url) {
      continue;
    }

    const hideButton = createButton(settings);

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

function createButton(settings: Settings): HTMLImageElement {
  const hideButton = document.createElement("img");
  hideButton.src = iconPath;
  hideButton.className = hideButtonClassName;
  hideButton.title = "非表示";
  // 新UIは、ボタンではない場所を押すとポストを開く準備（通信）を始める
  hideButton.setAttribute("role", "button");
  setEventListener(hideButton, settings);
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

function setEventListener(button: HTMLImageElement, settings: Settings) {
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
}
