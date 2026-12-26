// ----- コンテンツ -----
// 2026年11月以降、X は作り直した Web 版（以下「新UI」）へ順次移行している。
// 新UIには data-testid がないため、旧UIのセレクタを優先しつつ、新UIでは構造と ARIA 属性で探す。
// このファイルは chrome.* に依存させない（DOM 解析の検証で拡張機能の外から読み込むため）。

// hideButton用のアイコン（chrome.runtime.getURL に渡す）
// https://pictogram2.com/?p=280 「旗を振る人」を使用させていただきました
export const iconResourcePath = "./icons/hideButton.png";

// ポスト本体の候補
// 旧UI: article[data-testid='tweet']
// 新UI: 一覧は div[role='article'][data-href='/{ID}/status/{数字}']（中に article[role='none'] がある）
//       ポスト個別ページの本体は属性のない article
export const postCandidateSelector =
  "article[data-testid='tweet'], [role='article'][data-href], article";

// 新UIで一覧のポストを包む要素
export const listPostSelector = "[role='article'][data-href]";

// ポストのwrapper 非表示対象（旧UI）。新UIでは li を使う
export const zombieTweetSelector = "div[data-testid='cellInnerDiv']";

// ポスト右上の三点リーダー（旧UI）
export const legacyMenuButtonSelector = "button[data-testid='caret']";

// メニューを開くボタン（新UI）。リポスト・共有のボタン群にあるものは除いて使う
export const menuButtonCandidateSelector = "button[aria-haspopup='menu']";

// リポスト・いいね等のボタン群
export const engagementGroupSelector =
  "[role='group'], [data-engagement-action]";

// 三点リーダーを押した際に開くメニュー
export const openMenuSelector = "div[data-testid='Dropdown'], [role='menu']";

// メニューの項目
export const menuItemSelector = "[role='menuitem']";

// 非表示ボタン
export const hideButtonClassName = "hide-button";

// ポスト本文
export const tweetTextSelector =
  "[data-testid='tweetText'], [id$='-text'], [lang][dir='auto']";

// ポスト主の名前とID（旧UI）
export const userNameIdSelector = "div[data-testid='User-Name']";

// ----- メニュー項目の判定 -----

// ブロック解除の項目。ブロックの判定より先に調べる
export const unblockKeyWordPattern = /ブロック(を)?解除|unblock/i;

// ブロックの項目
export const blockKeyWordPattern = /ブロック|block/i;

// フォロー中の人の場合にメニューに表示される項目
export const unfollowKeyWordPattern = /フォロー(を)?解除|unfollow/i;

// 通報の項目
export const reportKeyWordPattern = /報告|report/i;

// ----- ブロック -----

// "{ID}さんをブロック"のボタン（旧UI）
export const blockButtonSelector = "div[data-testid='block']";

// ブロック確認のボタン（旧UI）
export const confirmBlockButtonSelector =
  "button[data-testid='confirmationSheetConfirm']";

// 確認ダイアログ（新UI）
export const dialogSelector = "[role='alertdialog'], [role='dialog']";

// 確認画面と、その周りを暗くする背景（旧UI: mask、新UI: xds-modal-backdrop）
export const confirmOverlaySelector =
  `${dialogSelector}, [data-testid='mask'], [data-slot='xds-modal-backdrop']`;

// 見せずに操作している間のメニューや確認画面に付ける印
export const hiddenOverlayAttribute = "data-zombie-hunter-hidden";

// ----- 通報 -----

// "ポストを報告"のボタン（旧UI）
export const reportButtonSelector = "div[data-testid='report']";

// 報告する理由の選択肢。並び順は投稿によって変わるので文言でスパムを探す
export const reportReasonSelector =
  "div[role='radiogroup'] label, [role='radio']";

// スパムの選択肢
export const spamKeyWordPattern = /スパム|spam/i;

// 報告画面「次へ」ボタン（旧UI）
export const nextButtonSelector =
  "button[data-testid='ChoiceSelectionNextButton']";

// 報告画面「次へ」ボタンの文言（新UI）
export const nextButtonKeyWordPattern = /^(次へ|送信|報告する|next|submit)$/i;

// 報告画面「完了」ボタン（旧UI）
export const completeButtonSelector =
  "button[data-testid='ocfSettingsListNextButton']";

// 報告画面「完了」ボタンの文言（新UI）
export const completeButtonKeyWordPattern = /^(完了|done)$/i;

// 報告が受け付けられなかったことを伝える部分。新UIは報告画面の中に出る。
// 旧UIは、報告画面の上に重なる alertdialog に loadErrorPatterns の文言で出る
export const reportErrorSelector = "[role='alert']";
export const reportErrorDialogSelector = "[role='alertdialog']";

// ----- 操作の結果 -----

// ブロックなどの結果を伝える、画面の端の短い知らせ（旧UI: toast、新UI: section の中の li）
export const toastSelector = "[data-testid='toast'], section[aria-live] li";

// ブロック（解除）できたことを伝える文言
export const blockChangedPattern =
  /ブロック(しました|解除しました|を解除しました)|blocked/i;

// ブロック（解除）が受け付けられなかったことを伝える文言
export const blockRejectedPatterns: readonly RegExp[] = [
  /制限に達しました|問題が発生しました|再度お試しください|やりなおしてください/,
  /limit|something went wrong|try again/i,
];

// ----- ページの状態 -----

// 主な内容が入る要素。トレンドなどの文言を拾わないよう、旧UIでは中央の列だけを見る
export const pageContentSelectors: readonly string[] = [
  "[data-testid='primaryColumn']",
  "main",
];

// 読み込み中の印。応答が遅いときや返ってこないときに、内容の代わりに出る（旧UI: progressbar、新UI: status）
export const loadingSelector =
  "[role='progressbar'], [role='status'][aria-label*='読み込み'], [role='status'][aria-label*='loading' i]";

// ポストの削除、アカウントの凍結・非公開・削除などで表示できないときの文言
// 旧UI「凍結されたアカウントによるものです」、新UI「凍結されたアカウントによるポストです」など
export const unavailablePatterns: readonly RegExp[] = [
  /(ポスト|ページ|アカウント)[はを][^。\n]{0,30}(存在しません|削除されました|凍結されています|違反しています)/,
  /(凍結された|非公開|存在しない)アカウントによる/,
  /ポストを表示できるアカウントを制限して/,
  /(post|page|account) (was deleted|violated|does(n[’']| no)t exist)/i,
  /(from|by) an? (suspended|protected) account|account suspended/i,
  /account that no longer exists|limits who can view/i,
];

// 理由を書かずに表示できないとだけ伝える文言。
// 同じスレッドにいる、自分がブロックした他の人の返信もこの文言に置き換わる
export const vagueUnavailablePattern =
  /(ポスト|ページ|アカウント)[はを][^。\n]{0,30}表示できません|(post|page|account) is unavailable/i;

// 連続アクセスで読み込みが止められたときなどの文言。この場合は再読み込みする
export const loadErrorPatterns: readonly RegExp[] = [
  /問題が発生しました|再読み込みしてください|しばらくしてからやりなおしてください/,
  /something went wrong|try reloading|please try again later/i,
];

// ログイン画面や、アカウントがロックされたときの確認画面のパス。どちらもユーザーの操作が要る
export const userActionPathPattern =
  /^\/(login|logout|account\/access|i\/flow|i\/jf\/onboarding)(\/|$)/;

// 通知の要素のID
export const notificationId = "zombie-hunter-notification";
