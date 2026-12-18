import { ZombiesMap } from "../lib/zombiesMap.ts";
import { findPosts, getPostCell, getPostUserId } from "./post.ts";

export function hideZombies(zombies: ZombiesMap) {
  for (const post of findPosts()) {
    const id = getPostUserId(post);

    if (id && zombies.has(id)) {
      const cell = getPostCell(post);
      if (cell.style.display !== "none") {
        cell.style.display = "none";
      }
    }
  }
}
