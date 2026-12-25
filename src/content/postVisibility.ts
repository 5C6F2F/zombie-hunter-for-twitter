// ポストの非表示・再表示
import { getPostCell } from "./post.ts";

// 新UIの一覧は、高さが 0 になった行を測り直さず、元の高さの隙間を残す。1px だけ残して詰めさせる
const collapsedRowHeight = "1px";

const findRow = (post: HTMLElement): HTMLElement | null => post.closest("li");

/** 一覧の行ごと隠すときは、行の高さを残すため中身だけを隠す */
function elementsToHide(post: HTMLElement): readonly HTMLElement[] {
  const cell = getPostCell(post);
  return cell === findRow(post)
    ? Array.from(cell.children).filter((child) => child instanceof HTMLElement)
    : [cell];
}

export function hidePost(post: HTMLElement): void {
  const visible = elementsToHide(post).filter(({ style }) =>
    style.display !== "none"
  );
  if (visible.length === 0) {
    return;
  }
  visible.forEach(({ style }) => style.display = "none");
  const row = findRow(post);
  if (row) {
    row.style.minHeight = collapsedRowHeight;
  }
}

export function showPost(post: HTMLElement): void {
  elementsToHide(post).forEach(({ style }) => style.display = "");
  const row = findRow(post);
  if (row) {
    row.style.minHeight = "";
  }
}
