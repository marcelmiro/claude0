import { readFileSync } from "node:fs";
import { join } from "node:path";

const FIXTURES_DIR = join(import.meta.dir, "..", "fixtures");

export function fixture(rel: string): string {
  return readFileSync(join(FIXTURES_DIR, rel), "utf8");
}
