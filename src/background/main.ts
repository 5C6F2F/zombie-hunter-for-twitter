// 一括通報のタブの見張り役。
// ページそのものを断られると、タブはブラウザのエラー画面（HTTP ERROR 429 など）になることがある。
// そこでは content script が動かず、自分では開き直せないので、外から開き直す。
// タブがクラッシュしたときや、途中で拡張機能が更新されたときも、同じように再開する。
import {
  askXTabs,
  startWatching,
  watchAlarmName,
  workingHereMessage,
} from "../lib/allPurgeWatch.ts";
import { allPurgeParam, allPurgeStartURL } from "../lib/consts.ts";
import { parseWebURL, sleep } from "../lib/lib.ts";
import {
  fetchAllPurgeRunning,
  fetchAllPurgeTabId,
  saveAllPurgeTabId,
} from "../storage/allPurgeStorage.ts";

type Tab = chrome.tabs.Tab;

// 次の人のページを読み込んでいる間も返事がないので、この時間をおいて確かめ直す。
// Service Worker は30秒間何もしないと止められるので、それより短くする
const recheckDelayMs = 20_000;
const answerTimeoutMs = 5_000;

const isAllPurgePage = ({ url }: Tab): boolean =>
  parseWebURL(url ?? "")?.searchParams.has(allPurgeParam) ?? false;

/** 作業中のタブがどこにもなければ、途中で止まっているタブを返す */
async function findStoppedTab(): Promise<Tab | null> {
  const xTabs = await askXTabs(answerTimeoutMs);
  if (xTabs.some(({ isWorking }) => isWorking)) {
    return null;
  }
  const silentTabs = xTabs
    .filter(({ isWorking }) => isWorking === null)
    .map(({ tab }) => tab);
  // 報告画面を開いている間は URL が変わるので、控えておいたタブの番号でも探す。
  // 最初のページから断られていれば、番号は控えられていない
  const workTabId = await fetchAllPurgeTabId();
  return silentTabs.find(({ id }) => id === workTabId) ??
    silentTabs.find(isAllPurgePage) ?? null;
}

async function reviveStoppedTab(): Promise<void> {
  if (!(await fetchAllPurgeRunning())) {
    await chrome.alarms.clear(watchAlarmName);
    return;
  }
  const stopped = await findStoppedTab();
  if (!stopped) {
    return;
  }
  await sleep(recheckDelayMs);
  const rechecked = await findStoppedTab();
  if (
    rechecked?.id !== undefined && rechecked.id === stopped.id &&
    rechecked.url === stopped.url && await fetchAllPurgeRunning()
  ) {
    console.warn("[Zombie Hunter for Twitter] Reopen the stopped tab");
    // 特定の人のページだけが開けないこともあるので、同じページは開き直さない
    await chrome.tabs.update(rechecked.id, { url: allPurgeStartURL });
  }
}

/** 作業中のタブを控える。見張りが消えていれば、始め直す */
async function rememberWorkTab(tabId: number): Promise<void> {
  await saveAllPurgeTabId(tabId);
  await startWatching();
}

/** ブラウザを開き直したり拡張機能が更新されたりすると見張りが消えることがあるので、途中なら始め直す */
async function resumeWatching(): Promise<void> {
  if (await fetchAllPurgeRunning()) {
    await startWatching();
  }
}

const logError = (error: unknown): void =>
  console.error("[Zombie Hunter for Twitter]", error);

chrome.runtime.onInstalled.addListener(() => {
  resumeWatching().catch(logError);
});
chrome.runtime.onStartup.addListener(() => {
  resumeWatching().catch(logError);
});
chrome.runtime.onMessage.addListener((message: unknown, { tab }) => {
  if (message === workingHereMessage && tab?.id !== undefined) {
    rememberWorkTab(tab.id).catch(logError);
  }
});
chrome.alarms.onAlarm.addListener(({ name }) => {
  if (name === watchAlarmName) {
    reviveStoppedTab().catch(logError);
  }
});
