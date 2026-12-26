import { zombieViewParam } from "../lib/consts.ts";
import { Settings } from "../lib/settings.ts";
import { ZombiesMap } from "../lib/zombiesMap.ts";
import { fetchSettingsFromStorage } from "../storage/settingStorage.ts";
import { fetchZombiesFromStorage } from "../storage/zombieStorage.ts";
import { listenToPointer } from "./button/pointer.ts";
import { addZombieButtons } from "./button/zombieButtons.ts";
import { hideZombies } from "./hideZombies.ts";
import { initialURL } from "./lib.ts";
import { restoreUsers } from "./restore/restoreUser.ts";
import { findTask, runTask } from "./task.ts";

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

  const task = await findTask();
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
