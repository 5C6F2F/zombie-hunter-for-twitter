import {
  allPurgeParam,
  purgeZombieParam,
  removeZombieParam,
  zombieViewParam,
} from "../lib/consts.ts";
import { withParam } from "../lib/lib.ts";
import { Settings } from "../lib/settings.ts";
import { ZombiesMap } from "../lib/zombiesMap.ts";
import {
  fetchAllPurgeRunning,
  saveAllPurgeRunning,
} from "../storage/allPurgeStorage.ts";
import { plusOneToTotalPurgeCounts } from "../storage/purgeCountStorage.ts";
import { fetchSettingsFromStorage } from "../storage/settingStorage.ts";
import {
  fetchZombiesFromStorage,
  removeZombieFromStorage,
} from "../storage/zombieStorage.ts";
import { addZombieButtons } from "./button/zombieButtons.ts";
import { hideZombies } from "./hideZombies.ts";
import { showNotification } from "./notification.ts";
import { describeBlockError, describePurgeError } from "./purge/errors.ts";
import { BlockOutcome, purge } from "./purge/purge.ts";
import { restoreUsers } from "./restore/restoreUser.ts";
import { unblock, UnblockError } from "./restore/unblock.ts";

type Task =
  | { readonly kind: "Remove"; readonly id: string }
  | { readonly kind: "Purge"; readonly id: string; readonly all: boolean }
  | { readonly kind: "AllPurgeStart" };

// 連続アクセスで読み込みが止められた場合に再読み込みする回数の上限。
// 1回あたり約15秒待つので、約10分間は待ち続ける。
const maxReloads = 40;

function parseTask(params: URLSearchParams): Task | null {
  const removeZombieId = params.get(removeZombieParam);
  if (removeZombieId) {
    return { kind: "Remove", id: removeZombieId };
  }
  const purgeZombieId = params.get(purgeZombieParam);
  const all = params.get(allPurgeParam) !== null;
  if (purgeZombieId) {
    return { kind: "Purge", id: purgeZombieId, all };
  }
  return all ? { kind: "AllPurgeStart" } : null;
}

const reloadCountKey = (): string =>
  `zombie-hunter-reload-count:${location.href}`;

/**
 * 作業用のタブでページを読み込めなかった場合だけ再読み込みする。
 * 通常の閲覧中には再読み込みしない（以前はタイムラインが見つからないと再読み込みし、新UIで約20秒ごとに再読み込みされていた）。
 */
function reloadIfAllowed(): boolean {
  const count = Number(sessionStorage.getItem(reloadCountKey()) ?? "0");
  if (count >= maxReloads) {
    sessionStorage.removeItem(reloadCountKey());
    return false;
  }
  sessionStorage.setItem(reloadCountKey(), String(count + 1));
  showNotification(
    `ページを読み込めないため再読み込みします (${count + 1}/${maxReloads})`,
    "warn",
  );
  location.reload();
  return true;
}

const clearReloadCount = (): void =>
  sessionStorage.removeItem(reloadCountKey());

function describeBlockOutcome(outcome: BlockOutcome): string {
  switch (outcome.kind) {
    case "Blocked":
      return "通報してブロックしました";
    case "AlreadyBlocked":
      return "通報しました（ブロック済み）";
    case "Unknown":
      return `通報しました（ブロックの確認に失敗: ${
        outcome.reason === "PostNotFound"
          ? "通報後にポストが表示されなくなりました"
          : describeBlockError(outcome.reason)
      }）`;
  }
}

function describeUnblockError(error: UnblockError): string {
  switch (error.kind) {
    case "PostUnavailable":
    case "PageNotLoaded":
    case "PostNotFound":
      return describePurgeError(error);
    default:
      return describeBlockError(error.kind);
  }
}

async function runRemove(id: string, zombies: ZombiesMap): Promise<void> {
  // ポップアップで削除済みだが、念のためここでも外す
  zombies.remove(id);
  await removeZombieFromStorage(id);

  showNotification(`${id} のブロックを解除しています...`);
  const result = await unblock(id);

  if (
    !result.isSuccess && result.error.kind === "PageNotLoaded" &&
    reloadIfAllowed()
  ) {
    return;
  }
  clearReloadCount();

  if (result.isSuccess) {
    showNotification(
      result.value === "Unblocked"
        ? `${id} のブロックを解除し、リストから削除しました`
        : `${id} はブロックしていなかったため、リストからの削除のみ行いました`,
    );
  } else {
    console.error(`Unblock failed for ${id}:`, result.error);
    showNotification(
      `${id} をリストから削除しましたが、ブロックを解除できませんでした: ${
        describeUnblockError(result.error)
      }`,
      "error",
    );
  }
}

async function runPurge(
  id: string,
  all: boolean,
  zombies: ZombiesMap,
): Promise<void> {
  if (all && !(await fetchAllPurgeRunning())) {
    showNotification("一括通報は停止されています");
    return;
  }

  showNotification(`${id} を通報しています...`);
  const result = await purge(id);

  if (
    !result.isSuccess && result.error.kind === "PageNotLoaded" &&
    reloadIfAllowed()
  ) {
    return;
  }
  clearReloadCount();

  if (result.isSuccess) {
    zombies.remove(id);
    await removeZombieFromStorage(id);
    await plusOneToTotalPurgeCounts();
    showNotification(
      `${id}: ${describeBlockOutcome(result.value)}`,
      result.value.kind === "Unknown" ? "warn" : "info",
    );
  } else if (result.error.kind === "PostUnavailable") {
    // 通報しようがないのでリストから外して次へ進む
    zombies.remove(id);
    await removeZombieFromStorage(id);
    showNotification(
      `${id}: ${describePurgeError(result.error)}。リストから外しました`,
      "warn",
    );
  } else {
    // 画面の変化などで失敗した場合はリストに残す。一括通報も止める（全員を素通りしてリストが空になるのを防ぐ）
    console.error(`Purge failed for ${id}:`, result.error);
    if (all) {
      await saveAllPurgeRunning(false);
    }
    showNotification(
      `${id} を通報できませんでした: ${describePurgeError(result.error)}${
        all ? "\n一括通報を停止しました" : ""
      }`,
      "error",
    );
    return;
  }

  if (all) {
    await goToNextZombie();
  }
}

async function goToNextZombie(): Promise<void> {
  if (!(await fetchAllPurgeRunning())) {
    showNotification("一括通報を停止しました");
    return;
  }

  const zombies = await fetchZombiesFromStorage();
  for (const zombie of zombies) {
    const url = withParam(zombie.url, purgeZombieParam, zombie.id);
    if (url) {
      // 値は空白以外なら何でも良い
      globalThis.location.href = withParam(url, allPurgeParam, "true") ?? url;
      return;
    }
  }

  await saveAllPurgeRunning(false);
  showNotification(
    zombies.length === 0
      ? "一括通報が完了しました"
      : `URL が不正なため通報できない対象が${zombies.length}人残っています`,
    zombies.length === 0 ? "info" : "warn",
  );
}

async function runTask(task: Task, zombies: ZombiesMap): Promise<void> {
  switch (task.kind) {
    case "Remove":
      return await runRemove(task.id, zombies);
    case "Purge":
      return await runPurge(task.id, task.all, zombies);
    case "AllPurgeStart":
      return await goToNextZombie();
  }
}

/** 拡張機能の更新・無効化後に古いスクリプトが動き続けてエラーを出さないよう、繰り返し処理を止める */
function startIntervals(
  tasks: ReadonlyArray<{ readonly run: () => unknown; readonly ms: number }>,
): void {
  const handles: number[] = [];
  const stopIfInvalidated = (error: unknown): void => {
    if (chrome.runtime?.id === undefined) {
      handles.forEach(clearInterval);
      return;
    }
    console.error(error);
  };
  for (const { run, ms } of tasks) {
    handles.push(setInterval(() => {
      try {
        Promise.resolve(run()).catch(stopIfInvalidated);
      } catch (error) {
        stopIfInvalidated(error);
      }
    }, ms));
  }
}

(async () => {
  const params = new URL(globalThis.location.href).searchParams;

  const fetchedSettings = await fetchSettingsFromStorage();
  const settings = new Settings(fetchedSettings);

  const fetchedZombies = await fetchZombiesFromStorage();
  const zombies = new ZombiesMap(fetchedZombies);

  const showZombieId = params.get(zombieViewParam);
  if (showZombieId) {
    zombies.remove(showZombieId);
  }

  const task = parseTask(params);
  if (task) {
    await runTask(task, zombies);
  }

  startIntervals([
    { run: () => addZombieButtons(zombies, settings), ms: 500 },
    { run: () => hideZombies(zombies), ms: 50 },
    { run: () => restoreUsers(zombies), ms: 500 },
  ]);
})().catch((error: unknown) => {
  console.error("[Zombie Hunter for Twitter]", error);
});
