// 非表示ボタンを押したときの処理。ポストをすぐに消してから、リストへの保存と X のメニューでのブロックを進める
import { sleep } from "../../lib/lib.ts";
import { Result, success } from "../../lib/result.ts";
import { User } from "../../lib/user.ts";
import { ZombiesMap } from "../../lib/zombiesMap.ts";
import {
  addZombieToStorage,
  removeZombieFromStorage,
} from "../../storage/zombieStorage.ts";
import { click, nextPaint, waitForChange } from "../lib.ts";
import {
  BlockError,
  closeMenu,
  findBlockMenuItem,
  findConfirmButton,
  isFollowingInOpenMenu,
  openPostMenu,
  setBlockStateFromMenu,
} from "../menu.ts";
import { showTemporaryNotification } from "../notification.ts";
import { withHiddenMenu } from "../overlay.ts";
import { getUserFromPost } from "../post.ts";
import { hidePost } from "../postVisibility.ts";
import { describeBlockError } from "../purge/errors.ts";
import { showUserPosts } from "../restore/restoreUser.ts";

/**
 * Operating: 拡張機能が X のメニューと確認画面を操作している
 * Asking: フォロー中の人をブロックするか、ユーザーが確認画面で選んでいる
 */
export type Phase = "Idle" | "Operating" | "Asking";

type Outcome = "Blocked" | "Cancelled";

let phase: Phase = "Idle";
export const currentPhase = (): Phase => phase;

async function during<T>(next: Phase, action: () => Promise<T>): Promise<T> {
  const previous = phase;
  phase = next;
  try {
    return await action();
  } finally {
    phase = previous;
  }
}

/** 渡した処理を、先に渡した処理が終わってから実行する関数を作る */
function createSerialRunner(): <T>(task: () => Promise<T>) => Promise<T> {
  let last: Promise<unknown> = Promise.resolve();
  return (task) => {
    const result = last.then(task);
    // 失敗は result を受け取った側が扱う。次の処理は、前の処理が失敗しても進める
    last = result.catch(() => undefined);
    return result;
  };
}

// リストは全体を読み直して保存するので、同時に保存すると片方が消える
const saveInOrder = createSerialRunner();

// メニューと確認画面は、同時に1人分しか操作できない
const operateInOrder = createSerialRunner();

/** 並んでいるブロックの操作が終わるまで待つ */
export const waitForOperations = (): Promise<void> =>
  operateInOrder(() => Promise.resolve());

// 処理中の人。小文字にそろえたID
const processingIds = new Set<string>();

export async function hideAndBlock(
  zombies: ZombiesMap,
  post: HTMLElement,
): Promise<void> {
  const zombie = getUserFromPost(post);
  if (!zombie) {
    showTemporaryNotification("ポストの情報を取得できませんでした", "error");
    return;
  }
  hidePost(post);

  // 同じ人の別のポストを続けて押したときは、先に始めた処理に任せる
  const key = zombie.id.toLowerCase();
  if (processingIds.has(key)) {
    return;
  }
  processingIds.add(key);
  try {
    const saving = saveInOrder(() => addToList(zombies, zombie));
    const [, result] = await Promise.all([
      saving,
      operateInOrder(() =>
        during("Operating", async () => {
          // 先にポストを消して見せる。X のメニューの処理が重いと、その間は画面が変わらない
          await nextPaint();
          return await withoutFocus(() =>
            withHiddenMenu(() => blockFromMenu(post, saving))
          );
        })
      ),
    ]);

    if (!result.isSuccess) {
      showTemporaryNotification(
        `${zombie.id} をブロックできませんでした（通報するときにブロックします）: ${
          describeBlockError(result.error)
        }`,
        "error",
      );
    } else if (result.value === "Cancelled") {
      // 誤クリックだと判定しリストから削除、ツイートを再表示。
      zombies.remove(zombie.id);
      await saveInOrder(() => removeZombieFromStorage(zombie.id));
      showUserPosts(zombie.id);
    }
  } finally {
    processingIds.delete(key);
  }
}

function blurActiveElement(): void {
  if (document.activeElement instanceof HTMLElement) {
    document.activeElement.blur();
  }
}

/**
 * 新UIは、メニューや確認画面を閉じると、その前にフォーカスがあった要素へフォーカスを戻す。
 * ポストのページでは元のポストの投稿者に移り、プロフィールの吹き出しが開いてしまうので、操作の前と後に外す。
 */
async function withoutFocus<T>(action: () => Promise<T>): Promise<T> {
  blurActiveElement();
  try {
    return await action();
  } finally {
    // 閉じた直後の処理で戻される
    await sleep(0);
    blurActiveElement();
  }
}

/** zombiesにだけある人はポップアップで削除されたとみなされるので、保存を終えてから追加する */
async function addToList(zombies: ZombiesMap, zombie: User): Promise<void> {
  await addZombieToStorage(zombie);
  zombies.add(zombie);
}

async function blockFromMenu(
  post: HTMLElement,
  saving: Promise<void>,
  isRetry = false,
): Promise<Result<Outcome, BlockError>> {
  const opened = await openPostMenu(post);
  if (!opened.isSuccess) {
    return opened;
  }

  if (isFollowingInOpenMenu()) {
    // フォロー中の人をブロックするとリロードされることがあるので、リストへの保存を終えてから選んでもらう
    await Promise.allSettled([saving]);
    const answer = await during("Asking", askToBlockFollowingUser);
    if (answer !== "NotShown") {
      await closeMenu(opened.value);
      return success(answer);
    }
  }

  const result = await setBlockStateFromMenu(opened.value, "blocked");
  if (result.isSuccess) {
    return success("Blocked");
  }
  // 途中で X がポストを作り直すと、確認画面が出ないことがある
  return result.error === "BlockConfirmNotFound" && post.isConnected && !isRetry
    ? await blockFromMenu(post, saving, true)
    : result;
}

/** フォロー中の人はブロックの確認画面を出し、ユーザー自身に選んでもらう */
async function askToBlockFollowingUser(): Promise<Outcome | "NotShown"> {
  const blockItem = await waitForChange(findBlockMenuItem, 1000);
  if (!blockItem || blockItem.state === "blocked") {
    return "NotShown";
  }
  click(blockItem.element);

  const shown = await waitForChange(
    () => findConfirmButton("notBlocked"),
    2000,
  );
  if (!shown) {
    return "NotShown";
  }
  return await waitForConfirmClosed() ? "Blocked" : "Cancelled";
}

/**
 * 確認画面が消えるまで待ち、「ブロック」が押されていたら true を返す。
 * 旧UIは確定するとリロードされるが、新UIはされないので、消えただけではキャンセルとみなせない。
 */
async function waitForConfirmClosed(): Promise<boolean> {
  let confirmed = false;
  const onClick = ({ target }: MouseEvent): void => {
    if (
      target instanceof Node &&
      findConfirmButton("notBlocked")?.contains(target)
    ) {
      confirmed = true;
    }
  };
  document.addEventListener("click", onClick, { capture: true });
  try {
    while (findConfirmButton("notBlocked")) {
      await sleep(50);
    }
    return confirmed;
  } finally {
    document.removeEventListener("click", onClick, { capture: true });
  }
}
