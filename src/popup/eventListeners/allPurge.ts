import { askXTabs, startWatching } from "../../lib/allPurgeWatch.ts";
import { allPurgeStartURL } from "../../lib/consts.ts";
import {
  fetchAllPurgeRunning,
  saveAllPurgeRunning,
} from "../../storage/allPurgeStorage.ts";
import { fetchZombiesFromStorage } from "../../storage/zombieStorage.ts";
import { allPurgeButtonId, allPurgeStopButtonId } from "../consts.ts";
import { hide, showFlex } from "./lib.ts";

const answerTimeoutMs = 1000;

export function allPurgeListener() {
  const allPurgeButton = document.getElementById(allPurgeButtonId);
  const allPurgeStopButton = document.getElementById(allPurgeStopButtonId);

  if (!allPurgeButton || !allPurgeStopButton) {
    return;
  }

  allPurgeButton.addEventListener("click", async (event) => {
    event.preventDefault();

    if ((await fetchZombiesFromStorage()).length === 0) {
      return;
    }

    await saveAllPurgeRunning(true);
    await startWatching();
    await openWorkTab();
  });

  // 処理中のタブは、いま通報している人の処理を終えたところで止まる。リトライを待っている間なら、すぐに止まる
  allPurgeStopButton.addEventListener("click", async (event) => {
    event.preventDefault();
    await saveAllPurgeRunning(false);
  });
}

/** 停止を押しても、作業中のタブはすぐには止まらない。その間にまた始めたら、そのタブで続ける（同時に進めると二重に通報する） */
async function openWorkTab(): Promise<void> {
  const xTabs = await askXTabs(answerTimeoutMs);
  const working = xTabs.find(({ isWorking }) => isWorking)?.tab;
  if (working?.id === undefined) {
    await chrome.tabs.create({ url: allPurgeStartURL });
    return;
  }
  // ほかの窓を前に出すとポップアップは閉じるので、最後にする
  await chrome.tabs.update(working.id, { active: true });
  await chrome.windows.update(working.windowId, { focused: true });
}

export async function renderAllPurgeState(): Promise<void> {
  const allPurgeButton = document.getElementById(allPurgeButtonId);
  const allPurgeStopButton = document.getElementById(allPurgeStopButtonId);

  if (!allPurgeButton || !allPurgeStopButton) {
    return;
  }

  if (await fetchAllPurgeRunning()) {
    hide(allPurgeButton);
    showFlex(allPurgeStopButton);
  } else {
    showFlex(allPurgeButton);
    hide(allPurgeStopButton);
  }
}
