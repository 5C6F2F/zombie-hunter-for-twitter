import { ZombiesMap } from "../lib/zombiesMap.ts";
import { findPosts, getPostUserId } from "./post.ts";
import { hidePost } from "./postVisibility.ts";

export function hideZombies(zombies: ZombiesMap) {
  for (const post of findPosts()) {
    const id = getPostUserId(post);

    if (id && zombies.has(id)) {
      hidePost(post);
    }
  }
}
