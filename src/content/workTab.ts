// 作業用のタブ（通報やブロック解除のために開いたタブ）で、できるまでやり直すための状態と待機。
// ページを移るたびに content script は作り直されるので、状態は sessionStorage で引き継ぐ。
// 一括通報は始めるたびに新しいタブを開くので、前回の状態は残らない。
import { sleep } from "../lib/lib.ts";
import { userActionPathPattern } from "./consts.ts";
import { isLoggedIn, isTabHidden } from "./lib.ts";
import { showCountdown, showNotification } from "./notification.ts";

type WorkState = {
  /** 一括通報の途中か */
  readonly isAllPurge: boolean;
  /** ログインしているのを確かめたことがあるか */
  readonly wasLoggedIn: boolean;
  /** 続けて待った回数 */
  readonly waits: number;
  /** 理由の分からない失敗が続いた回数 */
  readonly unclearStreak: number;
  /** 理由の分からない失敗の、人ごとの回数。小文字にそろえたIDで引く */
  readonly unclearCounts: Readonly<Record<string, number>>;
  /** ブロックする操作を済ませた人。小文字にそろえたID */
  readonly blockedIds: readonly string[];
  /** 最後にページを開こうとした人のID */
  readonly headingTo: string | null;
};

const storageKey = "zombie-hunter-work-tab";

const initialState: WorkState = {
  isAllPurge: false,
  wasLoggedIn: false,
  waits: 0,
  unclearStreak: 0,
  unclearCounts: {},
  blockedIds: [],
  headingTo: null,
};

// 理由の分からない失敗は、1人につきこの回数まで試し、できなければリストに残す
const maxUnclearFailures = 3;

// 誰も通報できないまま、理由の分からない失敗がこの回数を超えて続いたら、間隔を空ける
const maxUnclearStreakWithoutWait = 4;

function loadState(): WorkState {
  const saved = sessionStorage.getItem(storageKey);
  // 書き込むのは updateState だけ
  return saved === null
    ? initialState
    : { ...initialState, ...JSON.parse(saved) as Partial<WorkState> };
}

function updateState(
  change: (state: WorkState) => Partial<WorkState>,
): WorkState {
  const state = loadState();
  const updated = { ...state, ...change(state) };
  sessionStorage.setItem(storageKey, JSON.stringify(updated));
  return updated;
}

/** 作業用のページを開くたびに呼ぶ */
export const startWork = (isAllPurge: boolean): void => {
  updateState(({ wasLoggedIn }) => ({
    isAllPurge,
    wasLoggedIn: wasLoggedIn || isLoggedIn(),
  }));
};

/** 一括通報を終える。このタブが後で読み込み直されても、また始めないようにする */
export function endAllPurge(): void {
  sessionStorage.removeItem(storageKey);
  history.replaceState(history.state, "", location.pathname);
}

/** 一括通報の途中のタブか。ログイン画面などへ移されて、作業用のページではなくなっていることもある */
export const isAllPurgeTab = (): boolean => loadState().isAllPurge;

export const hasTriedBlock = (id: string): boolean =>
  loadState().blockedIds.includes(id.toLowerCase());

export const markBlockTried = (id: string): void => {
  updateState(({ blockedIds }) => ({
    blockedIds: [...blockedIds, id.toLowerCase()],
  }));
};

/** 次の人のページへ移る前に呼ぶ */
export const headFor = (id: string): void => {
  updateState(() => ({ headingTo: id }));
};

/**
 * 開こうとしたのに、ページを開けなかった人のID。
 * エラー画面になって見張り役に開き直されたり、X にほかのページへ移されたりするとこうなる。
 */
export function unreachedId(arrivedId: string | null): string | null {
  const { headingTo } = loadState();
  return headingTo === arrivedId ? null : headingTo;
}

/** 誰かを通報できたら呼ぶ。もう制限されていないので、次に失敗したときの間隔を最初に戻す */
export const resetWaits = (): void => {
  updateState(() => ({ waits: 0, unclearStreak: 0 }));
};

/** 今回の一括通報では、もう試さない人。小文字にそろえたID */
export const givenUpIds = (): ReadonlySet<string> =>
  new Set(
    Object.entries(loadState().unclearCounts)
      .filter(([, count]) => count >= maxUnclearFailures)
      .map(([id]) => id),
  );

export const giveUp = (id: string): void => {
  updateState(({ unclearCounts }) => ({
    unclearCounts: { ...unclearCounts, [id.toLowerCase()]: maxUnclearFailures },
  }));
};

/**
 * 理由の分からない失敗を数える。続きすぎていて、間隔を空けたほうがよければ true を返す。
 * その人のせいとは限らない失敗は、その人の回数に入れず、あきらめずに続ける。
 * - 背面のタブでの失敗。X の描画が途中で止まることがある
 * - 誰も通報できないまま続いている失敗。知らない形で制限されているのかもしれない（nextStep が TryFew のものを除く）
 */
export function countUnclearFailure(
  id: string,
  nextStep: "Postpone" | "TryFew",
): boolean {
  const key = id.toLowerCase();
  const { unclearStreak } = updateState((state) => {
    const unclearStreak = state.unclearStreak + 1;
    const isPersonal = !isTabHidden() &&
      (nextStep === "TryFew" || unclearStreak <= maxUnclearStreakWithoutWait);
    return {
      unclearStreak,
      unclearCounts: isPersonal
        ? {
          ...state.unclearCounts,
          [key]: (state.unclearCounts[key] ?? 0) + 1,
        }
        : state.unclearCounts,
    };
  });
  return unclearStreak > maxUnclearStreakWithoutWait;
}

/**
 * count 回目に待つ秒数: 10, 20, 40, 80, 120, 120...
 * 制限されている間に短い間隔で繰り返すと長引くおそれがあるので延ばしていくが、
 * 制限が解けたらすぐ再開できるよう、2分までにする。
 */
const retryWaitSeconds = (count: number): number =>
  Math.min(10 * 2 ** (count - 1), 120);

/**
 * やり直す前に間隔を空ける。やり直す回数に上限はない。
 * 待っている間に shouldWait が false になったら（停止ボタンが押されたときなど）、そこで戻る。
 */
export async function waitForRetry(
  reason: string,
  shouldWait: () => Promise<boolean>,
): Promise<void> {
  const { waits } = updateState((state) => ({ waits: state.waits + 1 }));
  await showCountdown(
    retryWaitSeconds(waits),
    (seconds) => `${reason}\n${seconds}秒後にリトライします（${waits}回目）`,
    shouldWait,
  );
}

/**
 * ログインや本人確認など、ユーザーの操作が要るか。
 * X が Cookie を変えても誤って待ち続けないよう、あったはずの Cookie が消えたときだけログアウトとみなす。
 */
export const needsUserAction = (): boolean =>
  userActionPathPattern.test(location.pathname) ||
  (loadState().wasLoggedIn && !isLoggedIn());

/** ユーザーの操作が済むか、shouldWait が false になるまで待つ。操作の邪魔にならないよう、ページは移動しない */
export async function waitForUserAction(
  shouldWait: () => Promise<boolean>,
): Promise<void> {
  while (needsUserAction() && await shouldWait()) {
    showNotification(
      "X からログインか本人確認を求められています。済ませると、続きから再開します",
      "warn",
    );
    await sleep(1000);
  }
}
