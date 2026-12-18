import { ZombiesMap } from "../lib/zombiesMap.ts";
import { fetchZombiesFromStorage } from "../storage/zombieStorage.ts";
import { noZombiesId, zombieListId } from "./consts.ts";
import { hide, setZombiesNum, showBlock } from "./eventListeners/lib.ts";

/** ストレージの内容で一覧を描き直す。ストレージが変わるたびに呼ぶ */
export async function renderZombies(): Promise<void> {
  const zombies = new ZombiesMap(await fetchZombiesFromStorage());

  const list = document.getElementById(zombieListId);
  const noZombies = document.getElementById(noZombiesId);
  if (!list || !noZombies) {
    return;
  }

  setZombiesNum(zombies.length);
  list.replaceChildren(...(zombies.parseToHTML()?.children ?? []));

  if (zombies.length === 0) {
    showBlock(noZombies);
  } else {
    hide(noZombies);
  }
}
