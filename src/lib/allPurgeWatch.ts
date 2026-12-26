// 一括通報のタブを見張るために、ポップアップ・background・content で共有するもの
import { sleep } from "./lib.ts";

// 見張りを繰り返す chrome.alarms の名前
export const watchAlarmName = "all-purge-watch";

// タブへの問い合わせ。一括通報の作業中なら true、終わっていれば false を返す
export const isWorkingMessage = "is-all-purge-working";

// タブから見張り役への知らせ。このタブで一括通報を進めている
export const workingHereMessage = "all-purge-working-here";

/** 見張りを始める。もう始めていれば何もしない。一括通報が終わると、見張り役が自分でやめる */
export async function startWatching(): Promise<void> {
  if (await chrome.alarms.get(watchAlarmName) === undefined) {
    await chrome.alarms.create(watchAlarmName, { periodInMinutes: 1 });
  }
}

export type XTab = {
  readonly tab: chrome.tabs.Tab;
  /** 一括通報の作業中か。返事がなければ（content script が動いていなければ）null */
  readonly isWorking: boolean | null;
};

async function askWorking(
  { id }: chrome.tabs.Tab,
  timeoutMs: number,
): Promise<XTab["isWorking"]> {
  if (id === undefined) {
    return null;
  }
  try {
    const answer: unknown = await Promise.race([
      chrome.tabs.sendMessage(id, isWorkingMessage),
      sleep(timeoutMs),
    ]);
    return typeof answer === "boolean" ? answer : null;
  } catch {
    // 受け取る content script がいない
    return null;
  }
}

/** X を開いているタブに、一括通報の作業中かを聞いて回る。固まっているタブの返事は timeoutMs まで待つ */
export async function askXTabs(timeoutMs: number): Promise<XTab[]> {
  const tabs = await chrome.tabs.query({ url: "*://x.com/*" });
  return await Promise.all(tabs.map(async (tab) => ({
    tab,
    isWorking: await askWorking(tab, timeoutMs),
  })));
}
