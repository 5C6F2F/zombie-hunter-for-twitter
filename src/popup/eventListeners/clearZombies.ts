import { saveZombiesToStorage } from "../../storage/zombieStorage.ts";
import { clearZombiesButtonId, clearZombiesConfirmTime } from "../consts.ts";

const defaultLabel = "一覧を空にする";
const confirmLabel = "もう一度押すと空にします";
const confirmingClassName = "confirming";

/**
 * 一覧を空にする。ブロックは解除しない。
 * 誤操作を防ぐため、一定時間内に2回押したときだけ実行する。
 */
export function clearZombiesListener() {
  const button = document.getElementById(clearZombiesButtonId);
  if (!button) {
    return;
  }

  let timer: number | undefined;
  const reset = () => {
    clearTimeout(timer);
    timer = undefined;
    button.textContent = defaultLabel;
    button.classList.remove(confirmingClassName);
  };

  button.addEventListener("click", async (event) => {
    event.preventDefault();

    if (timer === undefined) {
      button.textContent = confirmLabel;
      button.classList.add(confirmingClassName);
      timer = setTimeout(reset, clearZombiesConfirmTime);
      return;
    }

    reset();
    await saveZombiesToStorage([]);
  });
}
