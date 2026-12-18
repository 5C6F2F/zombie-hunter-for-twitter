import { ZombiesMap } from "../../lib/zombiesMap.ts";
import {
  fetchZombiesFromStorage,
  saveZombiesToStorage,
} from "../../storage/zombieStorage.ts";
import { exportButtonId, exportFileName, importButtonId } from "../consts.ts";
import {
  hideImportResultMessages,
  showCompleteMessage as showImportCompletedMessage,
  showFailMessage as showImportFailedMessage,
} from "../others/importResultMessage.ts";

export function importExportListener() {
  const importButton = document.getElementById(importButtonId);
  const exportButton = document.getElementById(exportButtonId);

  if (!importButton || !exportButton) {
    return;
  }

  importButton.addEventListener("change", importAction);
  exportButton.addEventListener("click", exportAction);
}

function importAction(event: Event) {
  const input = event.target;
  const file = input instanceof HTMLInputElement ? input.files?.[0] : undefined;

  if (!file) {
    return;
  }

  const reader = new FileReader();
  reader.onload = async () => {
    const content = reader.result;
    hideImportResultMessages();

    if (typeof content !== "string") {
      showImportFailedMessage("ファイルを読み込めませんでした");
      return;
    }

    // ポップアップを開いた後の変更を上書きしないよう、最新の内容に追加する
    const zombies = new ZombiesMap(await fetchZombiesFromStorage());
    const error = zombies.importData(content);

    if (error !== null) {
      showImportFailedMessage(error);
      return;
    }

    // 一覧はストレージの変更を受けて描き直される
    await saveZombiesToStorage(zombies.values());
    showImportCompletedMessage();
  };

  reader.onerror = () => {
    showImportFailedMessage(
      `ファイルを読み込めませんでした: ${reader.error?.message ?? ""}`,
    );
  };

  reader.readAsText(file);
}

async function exportAction() {
  const zombies = new ZombiesMap(await fetchZombiesFromStorage());
  const dataStr = zombies.getExportData();
  const blob = new Blob([dataStr], { type: "application/json" });
  const url = URL.createObjectURL(blob);

  const a = document.createElement("a");
  a.href = url;
  a.download = exportFileName;
  a.click();

  URL.revokeObjectURL(url);
}
