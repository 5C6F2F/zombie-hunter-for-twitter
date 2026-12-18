import { User } from "./user.ts";
import { Zombie } from "./zombie.ts";

type ImportedZombie = {
  readonly id: string;
  readonly name: string;
  readonly text: string;
  readonly url: string;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

function parseImportedZombie(value: unknown): ImportedZombie | null {
  if (!isRecord(value)) {
    return null;
  }
  const { id, name, text, url } = value;
  if (typeof id !== "string" || id.length === 0 || typeof url !== "string") {
    return null;
  }
  return {
    id,
    name: typeof name === "string" ? name : "",
    text: typeof text === "string" ? text : "",
    url,
  };
}

// ユーザーIDは大文字小文字を区別しない（新UIでは表示とリンク先で大文字小文字が違うことがある）
const toKey = (id: string): string => id.toLowerCase();

export class ZombiesMap {
  private _zombies: Map<string, Zombie>;

  constructor(initialZombies: Iterable<Zombie>) {
    this._zombies = new Map();
    for (const zombie of initialZombies) {
      this._zombies.set(toKey(zombie.id), zombie);
    }
  }

  get length(): number {
    return this._zombies.size;
  }

  /** 保存されている表記のままのID */
  *ids(): IterableIterator<string> {
    for (const zombie of this._zombies.values()) {
      yield zombie.id;
    }
  }

  values(): IterableIterator<Zombie> {
    return this._zombies.values();
  }

  add(zombie: User) {
    this._zombies.set(
      toKey(zombie.id),
      new Zombie(zombie.id, zombie.name, zombie.text, zombie.url),
    );
  }

  remove(id: string) {
    this._zombies.delete(toKey(id));
  }

  has(id: string): boolean {
    return this._zombies.has(toKey(id));
  }

  get(id: string): Zombie | undefined {
    return this._zombies.get(toKey(id));
  }

  parseToHTML(): HTMLElement | null {
    if (this.length === 0) {
      return null;
    }

    const html = document.createElement("div");

    // add()では末尾に追加されるので追加順に表示するため逆順にする
    for (const zombie of [...this._zombies.values()].reverse()) {
      html.appendChild(zombie.toHTML());
    }

    return html;
  }

  getExportData(): string {
    const data = Array.from(this._zombies.values()).map((zombie) => ({
      id: zombie.id,
      name: zombie.name,
      text: zombie.text,
      url: zombie.url,
    }));
    return JSON.stringify(data, null, 2);
  }

  /** 失敗した場合は理由を返す。既に存在するIDは無視し、新しいデータのみ追加する */
  importData(jsonString: string): string | null {
    let data: unknown;
    try {
      data = JSON.parse(jsonString);
    } catch (e) {
      return `JSON として読み込めません: ${
        e instanceof Error ? e.message : String(e)
      }`;
    }
    if (!Array.isArray(data)) {
      return "ファイルの形式が違います（配列ではありません）";
    }

    for (const item of data.map(parseImportedZombie)) {
      if (item && !this.has(item.id)) {
        this.add(new Zombie(item.id, item.name, item.text, item.url));
      }
    }

    return null;
  }
}
