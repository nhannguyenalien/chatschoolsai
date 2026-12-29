import postgres from "postgres";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
export const hash = (s) => createHash("sha256").update(s).digest("hex");
export const db = postgres(process.env.DATABASE_URL || undefined, {
  onnotice: () => {},
  connection: { timezone: "UTC" },
});
export async function migrate() {
  await db.unsafe(
    await readFile(new URL("./schema.sql", import.meta.url), "utf8"),
  );
}
