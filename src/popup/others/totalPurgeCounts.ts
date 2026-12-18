import { fetchTotalPurgeCounts } from "../../storage/purgeCountStorage.ts";
import { totalPurgeCountsId } from "../consts.ts";

export async function renderTotalPurgeCounts() {
  const totalPurgeCountsElement = document.getElementById(totalPurgeCountsId);
  if (totalPurgeCountsElement) {
    totalPurgeCountsElement.textContent = (await fetchTotalPurgeCounts())
      .toLocaleString();
  }
}
