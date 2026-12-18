import { allPurgeRunningKeyForStorage } from "./consts.ts";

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
