import { db, hash, migrate } from "./db.js";
import { randomBytes } from "node:crypto";
import { z } from "zod";
const [, , name, sender] = process.argv;
if (
  !name ||
  !z.email().safeParse(sender).success ||
  sender.split("@")[1] !== process.env.SENDER_DOMAIN
)
  throw Error("Specify tenant name and unique sender on SENDER_DOMAIN");
await migrate();
const key = randomBytes(32).toString("base64url");
const id = await db.begin(async (q) => {
  const [t] =
    await q`insert into tenants(name,sender) values(${name},${sender.toLowerCase()}) returning id`;
  await q`insert into api_keys values(${hash(key)},${t.id},array['send','contacts:*','templates:*','campaigns:*','analytics:read'],null)`;
  return t.id;
});
console.log({ id, key });
await db.end();
