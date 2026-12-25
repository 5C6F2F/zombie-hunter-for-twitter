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
  fetchAllPurgeProgress,
  fetchAllPurgeRunning,
  saveAllPurgeProgress,
  saveAllPurgeRunning,
} from "../storage/allPurgeStorage.ts";
import { plusOneToTotalPurgeCounts } from "../storage/purgeCountStorage.ts";
import { fetchSettingsFromStorage } from "../storage/settingStorage.ts";
import {
  fetchZombiesFromStorage,
  moveZombieToEndInStorage,
  removeZombieFromStorage,
} from "../storage/zombieStorage.ts";
import { listenToPointer } from "./button/pointer.ts";
import { addZombieButtons } from "./button/zombieButtons.ts";
import { hideZombies } from "./hideZombies.ts";
import { showCountdown, showNotification } from "./notification.ts";
import { parseStatusId, sameUserId } from "./post.ts";
import {
  describeBlockError,
  describePurgeError,
  isSkippable,
  PurgeError,
} from "./purge/errors.ts";
import { BlockOutcome, purge } from "./purge/purge.ts";
import { restoreUsers } from "./restore/restoreUser.ts";
import { unblock, UnblockError } from "./restore/unblock.ts";
import { Target } from "./target.ts";

type Task =
  | { readonly kind: "Remove"; readonly target: Target }
  | { readonly kind: "Purge"; readonly target: Target; readonly all: boolean }
  | { readonly kind: "AllPurgeStart" };

// 連続アクセスで読み込みが止められた場合に再読み込みする回数の上限と、その前に待つ秒数。
// すぐに繰り返すと制限が長引くので、間隔を 5, 15, 45, 120, 120... 秒と延ばし、合計で約25分待つ。
const maxReloads = 15;
const reloadWaitSeconds = (count: number): number =>
  Math.min(5 * 3 ** count, 120);

// 一括通報で続けてこの人数を通報できなかったら、X の画面が変わったとみなして止める。
// 削除・凍結された人は固まっていることがあるので（約2000人のリストで最大13人）、それより多くする
const maxSkipStreak = 15;

/**
 * タブを開いたときの URL。
 * 対象のユーザーIDが変わっていると X が URL を書き換えるので、location ではなく最初の URL を使う。
 */
const initialURL = (): URL =>
  new URL(
    performance.getEntriesByType("navigation")[0]?.name ?? location.href,
  );

function parseTask({ searchParams, pathname }: URL): Task | null {
  const statusId = parseStatusId(pathname);
  const removeZombieId = searchParams.get(removeZombieParam);
  if (removeZombieId) {
    return { kind: "Remove", target: { userId: removeZombieId, statusId } };
  }
  const purgeZombieId = searchParams.get(purgeZombieParam);
  const all = searchParams.get(allPurgeParam) !== null;
  if (purgeZombieId) {
    return { kind: "Purge", target: { userId: purgeZombieId, statusId }, all };
  }
  return all ? { kind: "AllPurgeStart" } : null;
}

const reloadCountKey = (): string =>
  `zombie-hunter-reload-count:${initialURL()}`;

/**
 * 作業用のタブでページを読み込めなかった場合だけ、少し待って読み込み直す。
 * 通常の閲覧中には再読み込みしない（以前はタイムラインが見つからないと再読み込みし、新UIで約20秒ごとに再読み込みされていた）。
 */
async function reloadIfAllowed(): Promise<boolean> {
  const count = Number(sessionStorage.getItem(reloadCountKey()) ?? "0");
  if (count >= maxReloads) {
    sessionStorage.removeItem(reloadCountKey());
    return false;
  }
  sessionStorage.setItem(reloadCountKey(), String(count + 1));
  await showCountdown(
    reloadWaitSeconds(count),
    (sec) =>
      `ページを読み込めないため、${sec}秒後に再読み込みします (${
        count + 1
      }/${maxReloads})`,
  );
  location.replace(initialURL());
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

async function runRemove(target: Target, zombies: ZombiesMap): Promise<void> {
  const id = target.userId;
  // ポップアップで削除済みだが、念のためここでも外す
  zombies.remove(id);
  await removeZombieFromStorage(id);

  showNotification(`${id} のブロックを解除しています...`);
  const result = await unblock(target);

  if (
    !result.isSuccess && result.error.kind === "PageNotLoaded" &&
    await reloadIfAllowed()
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

/** 通報できなかった人を飛ばして続けてよければ、経過に記録して true を返す */
async function skipInAllPurge(id: string, error: PurgeError): Promise<boolean> {
  if (!isSkippable(error)) {
    return false;
  }
  const { skippedIds, skipStreak } = await fetchAllPurgeProgress();
  await moveZombieToEndInStorage(id);
  await saveAllPurgeProgress({
    skippedIds: [...skippedIds, id],
    skipStreak: skipStreak + 1,
  });
  return skipStreak + 1 < maxSkipStreak;
}

async function resetSkipStreak(): Promise<void> {
  const progress = await fetchAllPurgeProgress();
  if (progress.skipStreak > 0) {
    await saveAllPurgeProgress({ ...progress, skipStreak: 0 });
  }
}

async function runPurge(
  target: Target,
  all: boolean,
  zombies: ZombiesMap,
): Promise<void> {
  const id = target.userId;
  if (all && !(await fetchAllPurgeRunning())) {
    showNotification("一括通報は停止されています");
    return;
  }

  showNotification(`${id} を通報しています...`);
  const result = await purge(target);

  if (
    !result.isSuccess && result.error.kind === "PageNotLoaded" &&
    await reloadIfAllowed()
  ) {
    return;
  }
  clearReloadCount();

  if (result.isSuccess) {
    const { block, currentId } = result.value;
    zombies.remove(id);
    await removeZombieFromStorage(id);
    await plusOneToTotalPurgeCounts();
    const renamed = currentId !== null && !sameUserId(currentId, id)
      ? `（現在のID: ${currentId}）`
      : "";
    showNotification(
      `${id}${renamed}: ${describeBlockOutcome(block)}`,
      block.kind === "Unknown" ? "warn" : "info",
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
    // 通報できなかった人は必ずリストに残す
    console.error(`Purge failed for ${id}:`, result.error);
    const message = `${id} を通報できませんでした: ${
      describePurgeError(result.error)
    }`;
    if (!all) {
      showNotification(message, "error");
      return;
    }
    if (!(await skipInAllPurge(id, result.error))) {
      await saveAllPurgeRunning(false);
      showNotification(
        `${message}\n一括通報を停止しました。対象はリストに残っています`,
        "error",
      );
      return;
    }
    showNotification(`${message}\nリストに残して次の人へ進みます`, "warn");
    await goToNextZombie();
    return;
  }

  if (all) {
    await resetSkipStreak();
    await goToNextZombie();
  }
}

async function goToNextZombie(): Promise<void> {
  if (!(await fetchAllPurgeRunning())) {
    showNotification("一括通報を停止しました");
    return;
  }

  const zombies = await fetchZombiesFromStorage();
  const { skippedIds } = await fetchAllPurgeProgress();
  const skipped = new Set(skippedIds.map((id) => id.toLowerCase()));
  const rest = zombies.filter(({ id }) => !skipped.has(id.toLowerCase()));
  for (const zombie of rest) {
    const url = withParam(zombie.url, purgeZombieParam, zombie.id);
    if (url) {
      // 値は空白以外なら何でも良い
      globalThis.location.href = withParam(url, allPurgeParam, "true") ?? url;
      return;
    }
  }

  await saveAllPurgeRunning(false);
  const skippedCount = zombies.length - rest.length;
  showNotification(
    [
      "一括通報が完了しました",
      ...(skippedCount > 0
        ? [`通報できなかった${skippedCount}人はリストに残しています`]
        : []),
      ...(rest.length > 0
        ? [`URL が不正なため通報できない対象が${rest.length}人残っています`]
        : []),
    ].join("\n"),
    zombies.length === 0 ? "info" : "warn",
  );
}

async function runTask(task: Task, zombies: ZombiesMap): Promise<void> {
  switch (task.kind) {
    case "Remove":
      return await runRemove(task.target, zombies);
    case "Purge":
      return await runPurge(task.target, task.all, zombies);
    case "AllPurgeStart":
      return await goToNextZombie();
  }
}

/** ページの内容が変わるたびに、次に描画される前に run を呼ぶ。返した関数で止める */
function runOnChange(run: () => void): () => void {
  let isScheduled = false;
  const observer = new MutationObserver(() => {
    if (isScheduled) {
      return;
    }
    isScheduled = true;
    requestAnimationFrame(() => {
      isScheduled = false;
      run();
    });
  });
  observer.observe(document.body, { childList: true, subtree: true });
  return () => observer.disconnect();
}

/** 拡張機能の更新・無効化後に古いスクリプトが動き続けてエラーを出さないよう、繰り返し処理を止める */
function startIntervals(
  tasks: ReadonlyArray<{ readonly run: () => unknown; readonly ms: number }>,
  onStop: () => void,
): void {
  const handles: number[] = [];
  const stopIfInvalidated = (error: unknown): void => {
    if (chrome.runtime?.id === undefined) {
      handles.forEach(clearInterval);
      onStop();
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
  const url = initialURL();

  const fetchedSettings = await fetchSettingsFromStorage();
  const settings = new Settings(fetchedSettings);

  const fetchedZombies = await fetchZombiesFromStorage();
  const zombies = new ZombiesMap(fetchedZombies);

  const showZombieId = url.searchParams.get(zombieViewParam);
  if (showZombieId) {
    zombies.remove(showZombieId);
  }

  const task = parseTask(url);
  if (task) {
    await runTask(task, zombies);
  }

  listenToPointer(zombies);
  // 続けて押している間に出てきたポストにも、すぐにボタンを付ける
  const stopAddingButtons = runOnChange(() => addZombieButtons(settings));
  startIntervals([
    { run: () => addZombieButtons(settings), ms: 500 },
    { run: () => hideZombies(zombies), ms: 50 },
    { run: () => restoreUsers(zombies), ms: 500 },
  ], stopAddingButtons);
})().catch((error: unknown) => {
  console.error("[Zombie Hunter for Twitter]", error);
});
