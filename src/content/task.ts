// 作業用のタブ（ポップアップから開いたタブ）で行う処理: 通報、一括通報、ブロックの解除
import { isWorkingMessage, workingHereMessage } from "../lib/allPurgeWatch.ts";
import {
  allPurgeParam,
  purgeZombieParam,
  removeZombieParam,
} from "../lib/consts.ts";
import { sleep, withParam } from "../lib/lib.ts";
import { failure } from "../lib/result.ts";
import { ZombiesMap } from "../lib/zombiesMap.ts";
import {
  fetchAllPurgeRunning,
  saveAllPurgeRunning,
} from "../storage/allPurgeStorage.ts";
import { plusOneToTotalPurgeCounts } from "../storage/purgeCountStorage.ts";
import {
  fetchZombiesFromStorage,
  moveZombieToEndInStorage,
  removeZombieFromStorage,
} from "../storage/zombieStorage.ts";
import { initialURL, isLoggedIn, isTabHidden } from "./lib.ts";
import { showNotification } from "./notification.ts";
import { parseStatusId, sameUserId } from "./post.ts";
import { describeError, nextStepFor, PurgeError } from "./purge/errors.ts";
import { purge } from "./purge/purge.ts";
import { unblock } from "./restore/unblock.ts";
import { Target } from "./target.ts";
import {
  countUnclearFailure,
  endAllPurge,
  givenUpIds,
  giveUp,
  hasTriedBlock,
  headFor,
  isAllPurgeTab,
  markBlockTried,
  needsUserAction,
  resetWaits,
  startWork,
  unreachedId,
  waitForRetry,
  waitForUserAction,
} from "./workTab.ts";

export type Task =
  | { readonly kind: "Remove"; readonly target: Target }
  | { readonly kind: "Purge"; readonly target: Target }
  /** target は一括通報の1人分。null なら、リストの先頭の人へ進む */
  | { readonly kind: "AllPurge"; readonly target: Target | null };

// ページの移動を始めても移らないときに、やり直すまでの時間。サーバーの応答が遅いだけのこともあるので延ばしていく
const navigationTimeoutMs = 10_000;
const maxNavigationTimeoutMs = 60_000;

// 1人だけの処理には停止ボタンがないので、タブが閉じられるまで続ける
const always = (): Promise<boolean> => Promise.resolve(true);

function parseTask({ searchParams, pathname }: URL): Task | null {
  const statusId = parseStatusId(pathname);
  const removeZombieId = searchParams.get(removeZombieParam);
  if (removeZombieId) {
    return { kind: "Remove", target: { userId: removeZombieId, statusId } };
  }
  const purgeZombieId = searchParams.get(purgeZombieParam);
  const target = purgeZombieId ? { userId: purgeZombieId, statusId } : null;
  if (searchParams.has(allPurgeParam)) {
    return { kind: "AllPurge", target };
  }
  return target && { kind: "Purge", target };
}

/** このページですること。なければ null */
export async function findTask(): Promise<Task | null> {
  const task = parseTask(initialURL());
  if (task) {
    return task;
  }
  // 一括通報の途中で X にログイン画面などへ移されると、URL からは分からなくなる
  if (!isAllPurgeTab()) {
    return null;
  }
  if (await fetchAllPurgeRunning()) {
    return { kind: "AllPurge", target: null };
  }
  endAllPurge();
  return null;
}

export async function runTask(task: Task, zombies: ZombiesMap): Promise<void> {
  startWork(task.kind === "AllPurge");
  switch (task.kind) {
    case "Remove":
      return await runRemove(task.target, zombies);
    case "Purge":
      return await runPurge(task.target, zombies);
    case "AllPurge":
      return await answeringWatcher(() => runAllPurge(task.target, zombies));
  }
}

/**
 * 見張り役（background）の問い合わせに答えながら、一括通報を進める。
 * 例外で止まったら、読み込み直してもらえるように、答えるのをやめる。
 */
async function answeringWatcher(work: () => Promise<void>): Promise<void> {
  let isWorking = true;
  const answer = (
    message: unknown,
    _sender: unknown,
    respond: (isWorking: boolean) => void,
  ): undefined => {
    if (message === isWorkingMessage) {
      respond(isWorking);
    }
  };
  chrome.runtime.onMessage.addListener(answer);
  chrome.runtime.sendMessage(workingHereMessage).catch((error: unknown) => {
    // 見張り役に伝わらなくても、一括通報は進められる
    console.warn("The watcher did not answer:", error);
  });
  try {
    await work();
    isWorking = false;
  } catch (error) {
    // 拡張機能が更新されると、chrome.runtime もなくなる
    chrome.runtime?.onMessage.removeListener(answer);
    throw error;
  }
}

/**
 * ページを移動する。移動すると content script は終わるので、戻ってこない。
 * X が同時にページを切り替えると取り消されることがあるので、移るまで繰り返す。
 */
async function navigate(
  url: string,
  timeoutMs = navigationTimeoutMs,
): Promise<never> {
  location.href = url;
  await sleep(timeoutMs);
  return await navigate(url, Math.min(timeoutMs * 2, maxNavigationTimeoutMs));
}

const reopenPage = (): Promise<never> => navigate(initialURL().href);

async function runRemove(target: Target, zombies: ZombiesMap): Promise<void> {
  const id = target.userId;
  // ポップアップで削除済みだが、念のためここでも外す
  await removeFromList(id, zombies);

  showNotification(`${id} のブロックを解除しています...`);
  const result = await unblock(target);
  if (result.isSuccess) {
    showNotification(
      result.value === "Unblocked"
        ? `${id} のブロックを解除し、リストから削除しました`
        : `${id} はブロックしていなかったため、リストからの削除のみ行いました`,
    );
    return;
  }

  const { error } = result;
  const reason = `${id} のブロックを解除できませんでした: ${
    describeError(error)
  }`;
  console.warn(`Unblock failed for ${id}:`, error);
  if (needsUserAction()) {
    await waitForUserAction(always);
  } else if (
    error.kind === "PageNotLoaded" || error.kind === "BlockRejected"
  ) {
    await waitForRetry(reason, always);
  } else {
    showNotification(`${reason}\nリストからは削除しました`, "error");
    return;
  }
  await reopenPage();
}

/** 1人だけ通報する */
async function runPurge(target: Target, zombies: ZombiesMap): Promise<void> {
  const error = await purgeAndRecord(target, zombies);
  if (error === null) {
    return;
  }
  const reason = `${target.userId} を通報できませんでした: ${
    describeError(error)
  }`;
  if (needsUserAction()) {
    await waitForUserAction(always);
  } else if (nextStepFor(error) === "Wait") {
    await waitForRetry(reason, always);
  } else {
    showNotification(reason, "error");
    return;
  }
  await reopenPage();
}

/** 一括通報の1人分。全員を処理し終えるか、停止ボタンが押されるまで続ける */
async function runAllPurge(
  target: Target | null,
  zombies: ZombiesMap,
): Promise<void> {
  if (!(await fetchAllPurgeRunning())) {
    endAllPurge();
    showNotification("一括通報は停止されています");
    return;
  }
  const unreached = unreachedId(target?.userId ?? null);
  if (unreached !== null) {
    await moveZombieToEndInStorage(unreached);
  }
  // 処理済みの人のページが読み込み直されることもあるので、リストにいる人だけを通報する
  const error = target && zombies.has(target.userId)
    ? await purgeAndRecord(target, zombies)
    : null;
  if (needsUserAction()) {
    await waitForUserAction(fetchAllPurgeRunning);
  } else if (target && error) {
    await prepareRetry(target.userId, error);
  }
  await goToNextZombie();
}

/** 通報してリストから外す。通報できなければ、リストに残したまま理由を返す */
async function purgeAndRecord(
  target: Target,
  zombies: ZombiesMap,
): Promise<PurgeError | null> {
  const id = target.userId;
  const isBlockedByUs = hasTriedBlock(id);
  showNotification(`${id} を通報しています...`);
  const result = await purge(target, isBlockedByUs)
    .catch((error: unknown) => {
      // 1人のために一括通報全体を止めない
      console.error(`Unexpected error for ${id}:`, error);
      return failure<PurgeError>({
        kind: "Unexpected",
        message: String(error),
      });
    });

  if (!result.isSuccess) {
    const { error } = result;
    // ログインしていないと、実際にはあるポストも表示できないことがあるので、リストから外さない
    if (error.kind !== "PostUnavailable" || !isLoggedIn()) {
      console.warn(`Purge failed for ${id}:`, error);
      return error;
    }
    await removeFromList(id, zombies);
    showNotification(
      `${id}: ${describeError(error)}。リストから外しました`,
      "warn",
    );
    return null;
  }

  if (result.value.kind === "Blocked") {
    markBlockTried(id);
    return await reopenPage();
  }
  await removeFromList(id, zombies);
  resetWaits();
  await plusOneToTotalPurgeCounts();

  const { currentId, isBlocked } = result.value;
  const name = currentId === null || sameUserId(currentId, id)
    ? id
    : `${id}（現在のID: ${currentId}）`;
  if (!isBlocked) {
    showNotification(
      `${name}: 通報しました（ブロックはできませんでした。メニューに項目がありません）`,
      "warn",
    );
    return null;
  }
  showNotification(
    `${name}: ${
      isBlockedByUs
        ? "通報してブロックしました"
        : "通報しました（ブロック済み）"
    }`,
  );
  return null;
}

async function removeFromList(id: string, zombies: ZombiesMap): Promise<void> {
  zombies.remove(id);
  await removeZombieFromStorage(id);
}

/** 通報できなかった人を最後に回す。制限されているようなら、次へ進む前に間隔を空ける */
async function prepareRetry(id: string, error: PurgeError): Promise<void> {
  const reason = `${id}: ${describeError(error)}`;
  const nextStep = nextStepFor(error);
  if (nextStep === "Skip") {
    giveUp(id);
  }
  if (
    nextStep === "Wait" ||
    (nextStep !== "Skip" && countUnclearFailure(id, nextStep))
  ) {
    // 背面にあるせいで失敗したのかもしれないので、タブが表に出たらすぐに再開する
    await waitForRetry(
      reason,
      isTabHidden()
        ? async () => isTabHidden() && await fetchAllPurgeRunning()
        : fetchAllPurgeRunning,
    );
  } else {
    showNotification(`${reason}\nリストに残して次の人へ進みます`, "warn");
  }
  // 同じ人だけがいつまでも失敗することもあるので、ほかの人を先に進める
  await moveZombieToEndInStorage(id);
}

async function goToNextZombie(): Promise<void> {
  if (!(await fetchAllPurgeRunning())) {
    endAllPurge();
    showNotification("一括通報を停止しました");
    return;
  }

  const zombies = await fetchZombiesFromStorage();
  const givenUp = givenUpIds();
  const rest = zombies.filter(({ id }) => !givenUp.has(id.toLowerCase()));
  for (const { id, url } of rest) {
    const purgeURL = withParam(url, purgeZombieParam, id);
    // 値は空白以外なら何でも良い
    const allPurgeURL = purgeURL && withParam(purgeURL, allPurgeParam, "true");
    if (allPurgeURL) {
      headFor(id);
      return await navigate(allPurgeURL);
    }
  }

  await saveAllPurgeRunning(false);
  endAllPurge();
  const givenUpCount = zombies.length - rest.length;
  showNotification(
    [
      "一括通報が完了しました",
      ...(givenUpCount > 0
        ? [`通報できなかった${givenUpCount}人はリストに残しています`]
        : []),
      ...(rest.length > 0
        ? [`URL が不正なため通報できない対象が${rest.length}人残っています`]
        : []),
    ].join("\n"),
    zombies.length === 0 ? "info" : "warn",
  );
}
