# README

![oneclick to block](https://github.com/user-attachments/assets/cb74a33d-ff07-40f3-9436-8f36386c8bf7)

![oneclick to report](https://github.com/user-attachments/assets/c445af29-7b39-4254-b7dc-0c8af4550a76)


## この拡張機能について

### インストールしたら...

1. Twitter (画像1枚目)

   + ツイートの右上、三点リーダーの左に旗を持った人のアイコンが追加されます。
   + インプレゾンビのツイートを見つけたらボタンを押してください。
   + ボタンを押すと、インプレゾンビをブロックした上でリストに追加されます。
     スパムが並んでいるときは、マウスを動かさずに続けて押すと、上から順に消えていきます。

2. ポップアップ (画像2枚目)

   + ポップアップからリストを確認できます。
   + 「通報開始」ボタンを押すと、リストの全員を通報する作業が始まります。
    全て自動なので、操作をする必要はありません。
    途中で「通報停止」を押しても、次に「通報開始」を押せば残りの人から再開します。

     + ユーザーIDを変えた人も、ポストの番号で探して通報します。
     + ポストの削除やアカウントの凍結などで表示できない人は、リストから外します。
     + アクセスを制限されたときは、できるようになるまで何度でも自動でやり直します。
     + それ以外の理由で通報できなかった人は、リストに残して次の人へ進みます。

   + リストの「対象一覧」の右の展開ボタンを押すと、追加されたツイートの一覧が見られます。
    それぞれのツイートの右側にある3つのアイコンの説明は以下の通りです。

     左: 新しいタブでそのツイートを表示します。

     中: リストからそのツイートを削除し、ブロック解除します。
            間違えて追加してしまったときに使います。

     右: そのツイートのみを通報します。

   + 「一覧を空にする」ボタンを2回続けて押すと、一覧を空にします。ブロックは解除しません。

※通報中にタブやポップアップを閉じても構いません。

※ブラウザの仕様上、通報作業中のタブを開いていないと処理が進まないようなので、別ウィンドウで動かすことをおすすめします。

### 注意

具体的な人数は不明ですが、以下のような事が起こることがあります。

+ 200人~を一度に通報した際、Twitterへのアクセスが停止されることがあります。
    アクセス過多が原因なので、数分間待てばもとに戻ります。
    その間も10秒~2分の間隔で自動でやり直し続け、アクセスが可能になり次第、通報作業も再開されます。

+ 500人~を一度に通報した際、自動的にログアウトされることがあります。
    ログインすればいつも通り使えます。
    通報作業中のタブでログインすると、続きから再開されます。本人確認を求められた場合も同じです。

## 使用したアイコン

### [HUMAN PICTOGRAM 2.0](https://pictogram2.com)

+ [[No.0061] ゾンビにはバット](https://pictogram2.com/?p=194)
+ [[No.0099] 旗を振る人](https://pictogram2.com/?p=280)

### [Lucide](https://lucide.dev)

+ [play](https://lucide.dev/icons/play)
+ [pause](https://lucide.dev/icons/pause)
+ [ban](https://lucide.dev/icons/ban)

### [カクレノ](https://kotonohaworks.com/free-icons/)

+ [外部リンク](https://kotonohaworks.com/free-icons/gaibu-link/)
+ [ゴミ箱／削除](https://kotonohaworks.com/free-icons/gomibako/)

## ライセンス

[LICENSE.md](https://github.com/5C6F2F/zombie-hunter-for-twitter/blob/main/LICENSE.md)を見てください。

この拡張機能は、tapioka.zip | シノ二ム (@tippumanf28) 氏の「zombie-buster」にインスパイアされて制作に至りました。
素晴らしい作品に感謝しております。

---

&nbsp;

&nbsp;

&nbsp;

&nbsp;

&nbsp;

## 開発

```sh
deno task build   # dist/ に出力。dist/ を「パッケージ化されていない拡張機能」として読み込む
```

X は 2026年11月から作り直した Web 版（新UI）へ順次移行しており、新UIには `data-testid` がありません。
`src/content/consts.ts` と `src/content/post.ts` で旧UI・新UIの両方に対応しています。

### 一括通報のやり直し

アクセスを制限されても自動でやり直し続けることが、この拡張機能の一番の目的です。
一括通報が終わるのは、全員の処理が済んだときと「通報停止」を押したときだけで、制限が原因の失敗には、やり直す回数の上限を設けていません。

+ 通報できなかった人をどうするかは、失敗の種類ごとに `src/content/purge/errors.ts` の `nextStepFor` で決めています。
+ 途中で断られると最初からやり直すので、同じ人を二重に報告しないよう、報告を必ず最後の手順にしています。
+ ページそのものを断られてブラウザのエラー画面になったときや、途中で拡張機能が更新されたときは、タブの中からはやり直せません。
  `src/background/main.ts` が1分ごとに見張って開き直します。`alarms` と `host_permissions` の権限はこのためのものです。

### 検証（`tools/`）

Playwright を使います（`uv venv .venv && uv pip install --python .venv/bin/python playwright deno && .venv/bin/playwright install chromium`）。

```sh
.venv/bin/python tools/e2e.py            # 模擬 X（新UI・旧UI）で一通りの動作を確認。実際の X には接続しない
.venv/bin/python tools/e2e.py --real     # 同じ確認を、模擬 X の代わりに本物の新UIのプログラムで行う
.venv/bin/python tools/real_ui.py        # 本物の新UIのプログラムを拡張機能付きで開き、手で触って確認
.venv/bin/python tools/replay_backup.py zombie-hunter-backup.json  # エクスポートした全員で一括通報が最後まで進むかを、模擬 X で確認
.venv/bin/python tools/dom_check.py      # 実際の新UIの HTML（ログアウト状態）でポストの解析を確認（※）
.venv/bin/python tools/console_probe.py  # 普段のブラウザで確認するためのファイルを ~/Downloads/zombie-hunter-test に作る
```

※ 2026年12月時点では、X がログアウト状態の HTML にポストを含めなくなったため失敗します。代わりに `e2e.py --real` を使ってください。

`e2e.py --real` と `real_ui.py` は、X が公開している新UIのプログラム（ログインせずに x.com を開くと読み込まれるもの）を取得し、
作り物のデータで手元で動かします。X のアカウントは要らず、ブロックや報告を押しても手元で受け止めるので X には送りません。

+ 実行するたびに、いま配信されている版を調べて使います。X の更新で拡張機能が動かなくなっていないかを確かめられます。
+ 取得したファイルは `tools/out/x-web/` に版ごとに保存します（リポジトリには入りません）。`--x-version` で以前の版も指定できます。
+ X のプログラムの作りが大きく変わると、動かし方の修正が必要になります。
  書き換える場所が見つからない場合は `tools/x_web.py`、ポストが表示されない場合は `tools/x_api.py` を直してください（どちらかはエラーに出ます）。
+ 旧UIと、X のサーバー側の動き（実際の報告の受け付けやアクセス制限）は確かめられません。

模擬 X の新UIは、このプログラムで確かめた動き（2026年12月25日時点）に合わせています。

`replay_backup.py` は、各ポストのいまの状態（ID の変更・削除・凍結など）を X 公式の oEmbed API（ログイン不要）で調べ、
同じ状態を模擬 X に作って動かします（最初の40人は、途中で何度もアクセスを制限される場合も確かめます）。実際の X に報告・ブロックは送信しません。調べた結果は `tools/out/` に保存して使い回します。

X は自動操作のブラウザからのログインを制限するので、ログインが必要な確認は普段のブラウザで行います。
`console_probe.py` で作った `extension/` を読み込み、x.com で DevTools のコンソールに `console_probe.js` を貼り付けると、
拡張機能と同じ関数でポスト・メニュー・報告画面を調べて結果を表示します（報告・ブロックは送信しません）。

### リリース

`public/manifest.json` を変更したコミットが main に入ると、GitHub Actions（`.github/workflows/release.yml`）が
`v<version>` のリリースを作り、ストアにアップロードする zip を添付します。
同じ version のタグが既にあると失敗するので、manifest.json を変えるときは version も上げてください。
Actions の画面から手動でも実行できます（main のみ）。
