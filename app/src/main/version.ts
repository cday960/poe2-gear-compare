import { closeSync, openSync, readSync } from "node:fs";
import { join } from "node:path";

/** Version of the PoB2 copy in a folder, from manifest.xml (in the first lines of a large file). */
export function pobVersionIn(dir: string): string | undefined {
  try {
    const fd = openSync(join(dir, "manifest.xml"), "r");
    try {
      const head = Buffer.alloc(1024);
      const n = readSync(fd, head, 0, head.length, 0);
      return /<Version[^>]*\bnumber="(\d+(?:\.\d+)*)"/.exec(head.toString("utf8", 0, n))?.[1];
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

export function isNewer(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d > 0;
  }
  return false;
}
