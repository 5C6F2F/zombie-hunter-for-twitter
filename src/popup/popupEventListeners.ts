import { allPurgeListener } from "./eventListeners/allPurge.ts";
import { clearZombiesListener } from "./eventListeners/clearZombies.ts";
import { importExportListener } from "./eventListeners/importExport.ts";
import { openCloseButtonEvent } from "./eventListeners/openCloseButton.ts";
import { zombieListListener } from "./eventListeners/removeAndPurge.ts";
import { settingsEventListener } from "./others/settings.ts";

export function popupEventListener() {
  openCloseButtonEvent();
  settingsEventListener();
  importExportListener();
  allPurgeListener();
  zombieListListener();
  clearZombiesListener();
}
