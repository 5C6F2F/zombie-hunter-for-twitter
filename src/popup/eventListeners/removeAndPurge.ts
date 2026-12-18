import { purgeZombieParam, removeZombieParam } from "../../lib/consts.ts";
import { withParam } from "../../lib/lib.ts";
import { ZombiesMap } from "../../lib/zombiesMap.ts";
import {
  fetchZombiesFromStorage,
  removeZombieFromStorage,
} from "../../storage/zombieStorage.ts";
import {
  purgeZombieClassName,
  removeUserClassName,
  tweetURLClassName,
  zombieClassNameSelector,
  zombieListId,
} from "../consts.ts";

// ----- イベントリスナー -----
// 一覧は描き直されるので、個々のボタンではなく一覧の要素で受け取る

export function zombieListListener() {
  const list = document.getElementById(zombieListId);
  if (!list) {
    return;
  }

  list.addEventListener("click", async (event) => {
    const target = event.target;
    if (!(target instanceof Element)) {
      return;
    }

    const zombieId = target.closest<HTMLElement>(zombieClassNameSelector)
      ?.dataset.zombieId;
    if (!zombieId) {
      return;
    }

    if (target.closest(`.${tweetURLClassName}`)) {
      event.preventDefault();
      await showZombieTweet(zombieId);
    } else if (target.closest(`.${removeUserClassName}`)) {
      event.preventDefault();
      await removeZombie(zombieId);
    } else if (target.closest(`.${purgeZombieClassName}`)) {
      event.preventDefault();
      await purgeZombie(zombieId);
    }
  });
}

// ----- 以下はcontentへの引き継ぎ -----
// タブを開くとポップアップは閉じるので、開いた後の処理は content 側で行う

const fetchZombie = async (id: string) =>
  new ZombiesMap(await fetchZombiesFromStorage()).get(id);

async function showZombieTweet(zombieId: string) {
  const url = (await fetchZombie(zombieId))?.noHideURL;
  if (url) {
    await chrome.tabs.create({ url });
  }
}

/**
 * リストから外し、ブロック解除のためにポストを開く。
 * 以前はブロック解除が終わってから content 側でリストから外していたため、
 * ブロック解除に失敗すると（X の画面の変更など）いつまでもリストから消えなかった。
 */
async function removeZombie(zombieId: string) {
  const zombie = await fetchZombie(zombieId);
  await removeZombieFromStorage(zombieId);

  const url = zombie && withParam(zombie.url, removeZombieParam, zombie.id);
  if (url) {
    await chrome.tabs.create({ url });
  }
}

async function purgeZombie(zombieId: string) {
  const zombie = await fetchZombie(zombieId);
  const url = zombie && withParam(zombie.url, purgeZombieParam, zombie.id);
  if (url) {
    await chrome.tabs.create({ url });
  }
}
