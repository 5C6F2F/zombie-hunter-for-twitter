import { ZombiesMap } from "../../lib/zombiesMap.ts";
import { fetchZombiesFromStorage } from "../../storage/zombieStorage.ts";
import { findPosts, getPostUserId } from "../post.ts";
import { showPost } from "../postVisibility.ts";

// 小文字にそろえたID
const restoreIds = new Set<string>();

export async function restoreUsers(zombies: ZombiesMap) {
  // 読み込みを待つ間に追加された人を「削除された」と取り違えないよう、先に控えておく
  const knownIds = [...zombies.ids()];
  const fetchedZombies = await fetchZombiesFromStorage();
  const newZombies = new ZombiesMap(fetchedZombies);
  extractReAddedZombies(zombies, newZombies);
  extractRestore(knownIds, zombies, newZombies);
  enVisible();
}

function extractReAddedZombies(zombies: ZombiesMap, newZombies: ZombiesMap) {
  // 復活した人が再び追加されたのでrestoreIdsとzombiesとnewZombies全てにあるが、restoreIdsからは消す
  for (const zombieId of restoreIds) {
    if (zombies.has(zombieId) && newZombies.has(zombieId)) {
      restoreIds.delete(zombieId);
    }
  }
}

function extractRestore(
  knownIds: readonly string[],
  zombies: ZombiesMap,
  newZombies: ZombiesMap,
) {
  // もともとzombiesにはあったが、ポップアップで削除されてnewZombiesにはないものは復活とされる
  for (const zombieId of knownIds) {
    if (!newZombies.has(zombieId)) {
      restoreIds.add(zombieId.toLowerCase());
      zombies.remove(zombieId);
    }
  }
}

function enVisible() {
  if (restoreIds.size === 0) {
    return;
  }
  for (const post of findPosts()) {
    const id = getPostUserId(post);
    if (id && restoreIds.has(id.toLowerCase())) {
      showPost(post);
    }
  }
}

/** 指定したユーザーのポストを再表示する */
export function showUserPosts(id: string) {
  for (const post of findPosts()) {
    const postUserId = getPostUserId(post);
    if (postUserId && postUserId.toLowerCase() === id.toLowerCase()) {
      showPost(post);
    }
  }
}
