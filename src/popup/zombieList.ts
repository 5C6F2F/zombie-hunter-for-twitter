import { ZombiesMap } from "../lib/zombiesMap.ts";
import { fetchZombiesFromStorage } from "../storage/zombieStorage.ts";
import { clearZombiesId, noZombiesId, zombieListId } from "./consts.ts";
import {
  hide,
  setZombiesNum,
  showBlock,
  showFlex,
} from "./eventListeners/lib.ts";

/** ストレージの内容で一覧を描き直す。ストレージが変わるたびに呼ぶ */
export async function renderZombies(): Promise<void> {
  const zombies = new ZombiesMap(await fetchZombiesFromStorage());

  const list = document.getElementById(zombieListId);
  const noZombies = document.getElementById(noZombiesId);
  const clearZombies = document.getElementById(clearZombiesId);
  if (!list || !noZombies || !clearZombies) {
    return;
  }

  setZombiesNum(zombies.length);
  list.replaceChildren(...(zombies.parseToHTML()?.children ?? []));

  if (zombies.length === 0) {
    showBlock(noZombies);
    hide(clearZombies);
  } else {
    hide(noZombies);
    showFlex(clearZombies);
  }
}
