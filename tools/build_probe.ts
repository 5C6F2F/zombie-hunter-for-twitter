// tools/probes/*_entry.ts を tools/out/ にバンドルする（tools/*.py から呼ぶ）
import { bundle } from "https://deno.land/x/emit@0.40.0/mod.ts";

for (const name of Deno.args) {
  const url = new URL(import.meta.resolve(`./probes/${name}_entry.ts`));
  const { code } = await bundle(url);
  await Deno.mkdir(new URL("./out/", import.meta.url), { recursive: true });
  await Deno.writeTextFile(new URL(`./out/${name}.js`, import.meta.url), code);
}
