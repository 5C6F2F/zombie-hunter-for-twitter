import {
  allPurgeRunningKeyForStorage,
  allPurgeTabIdKeyForStorage,
} from "./consts.ts";

/**
 * 一括通報の実行中フラグ。
 * ポップアップはタブを開いた時点で閉じるので、停止の指示はストレージ経由で content に伝える。
 */
export async function fetchAllPurgeRunning(): Promise<boolean> {
  const result = await chrome.storage.local.get(allPurgeRunningKeyForStorage);
  return result[allPurgeRunningKeyForStorage] === true;
}

export async function saveAllPurgeRunning(running: boolean): Promise<void> {
  await chrome.storage.local.set({ [allPurgeRunningKeyForStorage]: running });
}

/** 一括通報を最後に進めていたタブの番号。タブが閉じられても残っている */
export async function fetchAllPurgeTabId(): Promise<number | null> {
  const result = await chrome.storage.local.get(allPurgeTabIdKeyForStorage);
  const id: unknown = result[allPurgeTabIdKeyForStorage];
  return typeof id === "number" ? id : null;
}

export async function saveAllPurgeTabId(id: number): Promise<void> {
  await chrome.storage.local.set({ [allPurgeTabIdKeyForStorage]: id });
}
