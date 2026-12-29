import { app } from "./api.js";
import { migrate } from "./db.js";
import { tick } from "./worker.js";
import { setTimeout as sleep } from "node:timers/promises";
const e = process.env,
  p = e.MAIL_PROVIDER;
if (
  !e.UNSUB_SECRET ||
  e.UNSUB_SECRET.length < 32 ||
  !e.PUBLIC_URL?.startsWith("https://")
)
  throw Error("Missing secret or HTTPS URL");
await migrate();
app.listen(3000);
if (e.ENABLE_SEND === "true") {
  if (!(
    (p === "resend" && e.RESEND_API_KEY && e.RESEND_WEBHOOK_SECRET) ||
    (p === "brevo" && e.BREVO_API_KEY && e.BREVO_WEBHOOK_TOKEN) ||
    (p === "ses" && e.SES_CONFIGURATION_SET)
  ))
    throw Error("Missing provider configuration");
  while (true) {
    try {
      await tick(p);
    } catch (e) {
      console.error("worker", e.code || e.name);
    }
    await sleep(550);
  }
}
