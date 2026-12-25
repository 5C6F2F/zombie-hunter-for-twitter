import { allPurgeStartURL } from "../../lib/consts.ts";
import {
  fetchAllPurgeRunning,
  saveAllPurgeRunning,
  startAllPurge,
} from "../../storage/allPurgeStorage.ts";
import { fetchZombiesFromStorage } from "../../storage/zombieStorage.ts";
import { allPurgeButtonId, allPurgeStopButtonId } from "../consts.ts";
import { hide, showFlex } from "./lib.ts";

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

    await startAllPurge();
    await chrome.tabs.create({ url: allPurgeStartURL });
  });

  // 処理中のタブは、いま通報している人の処理を終えたところで止まる
  allPurgeStopButton.addEventListener("click", async (event) => {
    event.preventDefault();
    await saveAllPurgeRunning(false);
  });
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
