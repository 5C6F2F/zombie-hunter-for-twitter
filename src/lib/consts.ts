// ポップアップから対象のツイートにアクセスした際のパラメーター
// このパラメーターがある場合、非表示処理を停止させる
export const zombieViewParam = "zombie-view";

// ポップアップから削除ボタンを押した際に追加するパラメーター
// このパラメーターがある場合、ブロックを解除したうえでリストから登録を外す
export const removeZombieParam = "remove-zombie";

// ポップアップからブロックボタンを押した際に追加するパラメーター
// このパラメーターがある場合、ブロック・通報の処理をする
export const purgeZombieParam = "purge-zombie";

export const ellipsisMark = "...";

// 全員を処理
export const allPurgeParam = "all-purge";

// 一括通報の開始ページ
// twitter.com からのリダイレクトでパラメーターが落ちないよう x.com を直接開く
export const allPurgeStartURL = `https://x.com/home?${allPurgeParam}=true`;
