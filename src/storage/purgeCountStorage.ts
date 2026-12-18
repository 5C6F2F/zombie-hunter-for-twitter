import { totalPurgeCountsKeyForStorage } from "./consts.ts";

export async function fetchTotalPurgeCounts(): Promise<number> {
  const result = await chrome.storage.local.get(totalPurgeCountsKeyForStorage);
  const counts = Number(result[totalPurgeCountsKeyForStorage] ?? 0);
  return Number.isFinite(counts) ? counts : 0;
}

export async function saveTotalPurgeCounts(newCounts: number) {
  await chrome.storage.local.set({
    [totalPurgeCountsKeyForStorage]: newCounts,
  });
}

/** 通報できたら content 側で数える（ポップアップはタブを開いた時点で閉じるため） */
export async function plusOneToTotalPurgeCounts(): Promise<number> {
  const newCounts = (await fetchTotalPurgeCounts()) + 1;
  await saveTotalPurgeCounts(newCounts);
  return newCounts;
}
