import {
  allPurgeProgressKeyForStorage,
  allPurgeRunningKeyForStorage,
} from "./consts.ts";

/** 一括通報の途中経過。1人ごとにページを移動して content script が作り直されるので、ストレージで引き継ぐ */
export type AllPurgeProgress = {
  /** 今回通報できず、飛ばした人のID。リストには残っている */
  readonly skippedIds: readonly string[];
  /** 続けて飛ばした人数 */
  readonly skipStreak: number;
};

const initialProgress: AllPurgeProgress = { skippedIds: [], skipStreak: 0 };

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

/** 前回の途中経過を消して、実行中にする */
export async function startAllPurge(): Promise<void> {
  await chrome.storage.local.set({
    [allPurgeProgressKeyForStorage]: initialProgress,
    [allPurgeRunningKeyForStorage]: true,
  });
}

function parseProgress(value: unknown): AllPurgeProgress {
  if (
    typeof value !== "object" || value === null ||
    !("skippedIds" in value) || !Array.isArray(value.skippedIds) ||
    !("skipStreak" in value) || typeof value.skipStreak !== "number"
  ) {
    return initialProgress;
  }
  return {
    skippedIds: value.skippedIds.filter((id) => typeof id === "string"),
    skipStreak: value.skipStreak,
  };
}

export async function fetchAllPurgeProgress(): Promise<AllPurgeProgress> {
  const result = await chrome.storage.local.get(allPurgeProgressKeyForStorage);
  return parseProgress(result[allPurgeProgressKeyForStorage]);
}

export async function saveAllPurgeProgress(
  progress: AllPurgeProgress,
): Promise<void> {
  await chrome.storage.local.set({ [allPurgeProgressKeyForStorage]: progress });
}
