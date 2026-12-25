import { noName, separator, zombiesKeyForStorage } from "./consts.ts";
import { User } from "../lib/user.ts";
import { Zombie } from "../lib/zombie.ts";
import { ZombiesMap } from "../lib/zombiesMap.ts";

export async function fetchZombiesFromStorage(): Promise<Zombie[]> {
  const result = await chrome.storage.local.get(zombiesKeyForStorage);
  const value: unknown = result[zombiesKeyForStorage];

  if (typeof value !== "string" || value.length === 0) {
    return [];
  }

  return parseStorageValue(value);
}

export async function saveZombiesToStorage(
  zombies: Iterable<Zombie>,
): Promise<void> {
  await chrome.storage.local.set({
    [zombiesKeyForStorage]: serializeZombies(zombies),
  });
}

/**
 * リストを読み直して書き換える。
 * 一括通報をしながら別のタブで非表示ボタンを押しても、互いの変更を上書きしないよう、X のタブどうしで順番に行う。
 */
async function updateZombiesInStorage(
  change: (zombies: Zombie[]) => Iterable<Zombie>,
): Promise<void> {
  await navigator.locks.request("zombie-hunter-list", async () => {
    await saveZombiesToStorage(change(await fetchZombiesFromStorage()));
  });
}

/** 1人だけリストに加える */
export async function addZombieToStorage(user: User): Promise<void> {
  await updateZombiesInStorage((zombies) => {
    const updated = new ZombiesMap(zombies);
    updated.add(user);
    return updated.values();
  });
}

const hasId = (id: string) => (zombie: Zombie): boolean =>
  zombie.id.toLowerCase() === id.toLowerCase();

/** 1人だけリストから外す */
export async function removeZombieFromStorage(id: string): Promise<void> {
  const isTarget = hasId(id);
  await updateZombiesInStorage((zombies) =>
    zombies.filter((zombie) => !isTarget(zombie))
  );
}

/** 通報できなかった人をリストの最後に回し、ほかの人から進められるようにする */
export async function moveZombieToEndInStorage(id: string): Promise<void> {
  const isTarget = hasId(id);
  await updateZombiesInStorage((zombies) => [
    ...zombies.filter((zombie) => !isTarget(zombie)),
    ...zombies.filter(isTarget),
  ]);
}

export function serializeZombies(zombies: Iterable<Zombie>): string {
  let result = "";
  for (const zombie of zombies) {
    // 名前が記号のみの場合、name.lengthは0になる
    const name = zombie.name.length === 0 ? noName : zombie.name;

    // ツイート本文の中に区切り文字と同じ文字列が含まれている場合、それを空文字列に変換
    const text = zombie.text.replaceAll(separator, "");

    result +=
      `${zombie.id}${separator}${name}${separator}${text}${separator}${zombie.url}${separator}`;
  }
  return result;
}

export function parseStorageValue(value: string): Zombie[] {
  const elements = value.split(separator);
  const parsedZombies: Zombie[] = [];

  for (let i = 0; i + 4 <= elements.length; i += 4) {
    const [id, name, text, url] = elements.slice(i, i + 4);
    if (
      id === undefined || name === undefined || text === undefined ||
      url === undefined
    ) {
      break;
    }
    // 保存時に空の名前を noName にしているので戻す
    parsedZombies.push(new Zombie(id, name === noName ? "" : name, text, url));
  }
  return parsedZombies;
}
