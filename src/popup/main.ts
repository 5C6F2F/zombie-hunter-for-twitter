import { Settings } from "../lib/settings.ts";
import {
  allPurgeRunningKeyForStorage,
  totalPurgeCountsKeyForStorage,
  zombiesKeyForStorage,
} from "../storage/consts.ts";
import { fetchSettingsFromStorage } from "../storage/settingStorage.ts";
import { renderAllPurgeState } from "./eventListeners/allPurge.ts";
import { hideImportResultMessages } from "./others/importResultMessage.ts";
import { reflectSettings } from "./others/settings.ts";
import { renderTotalPurgeCounts } from "./others/totalPurgeCounts.ts";
import { popupEventListener } from "./popupEventListeners.ts";
import { renderZombies } from "./zombieList.ts";

popupEventListener();
hideImportResultMessages();

// 通報・削除はタブ側で進むので、ストレージの変化を受けて表示を更新する
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") {
    return;
  }
  if (zombiesKeyForStorage in changes) {
    void renderZombies();
  }
  if (totalPurgeCountsKeyForStorage in changes) {
    void renderTotalPurgeCounts();
  }
  if (allPurgeRunningKeyForStorage in changes) {
    void renderAllPurgeState();
  }
});

(async () => {
  const fetchedSettings = await fetchSettingsFromStorage();
  reflectSettings(new Settings(fetchedSettings));

  await Promise.all([
    renderZombies(),
    renderTotalPurgeCounts(),
    renderAllPurgeState(),
  ]);
})().catch((error: unknown) => {
  console.error("[Zombie Hunter for Twitter]", error);
});
