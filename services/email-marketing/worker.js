import { db } from "./db.js";
import { deliver } from "./mail.js";
export async function record(q, j, event) {
  const t = j.tenant_id;
  await q`select id from tenants where id=${t} for update`;
  const added =
    await q`insert into events(tenant_id,job,event) values(${t},${j.id},${event}) on conflict do nothing returning job`;
  if (
    !added.length ||
    !["bounced", "complained", "unsubscribed"].includes(event)
  )
    return;
  await q`update resources set status=${event} where tenant_id=${t} and id=${j.contact} and status='subscribed'`;
  if (event === "unsubscribed") return;
  const [r] =
    await q`select count(*) filter(where event='sent') sent,count(*) filter(where event='bounced') bounced,count(*) filter(where event='complained') complained from events where tenant_id=${t} and created_at>now()-interval '30 days'`;
  if (r.bounced > r.sent * 0.05 || r.complained > r.sent * 0.001) {
    await q`update tenants set status='suspended' where id=${t}`;
    await q`update resources set status='paused' where tenant_id=${t} and kind='campaigns' and status in ('queued','sending')`;
    console.error("ALERT tenant suspended", t, r);
  }
}
// Only retry a message after definite rejection or failure before connecting.
// An ambiguous response opens the circuit for subsequent messages only.
export function createRouter(now = Date.now) {
  let retryAt = 0;
  return async (primary, t, j, send, beforeFallback) => {
    const attempt = async (p, tenant) => {
      const id = await send(p, tenant, j);
      if (!id) throw Error("missing provider id");
      return id;
    };
    if (
      primary !== "resend" ||
      !process.env.BREVO_API_KEY ||
      !process.env.BREVO_WEBHOOK_TOKEN ||
      !/^[a-z0-9._+-]+@news\.schoolsai\.work$/i.test(t.sender)
    )
      return attempt(primary, t);
    if (now() >= retryAt) {
      try {
        return await attempt(primary, t);
      } catch (e) {
        const status = e.providerStatus;
        const safe =
          [401, 429].includes(status) ||
          [
            "ENOTFOUND",
            "EAI_AGAIN",
            "ECONNREFUSED",
            "UND_ERR_CONNECT_TIMEOUT",
          ].includes(e.cause?.code);
        const unknown =
          status >= 500 ||
          e.name === "TimeoutError" ||
          e.message === "fetch failed" ||
          e.message === "missing provider id" ||
          e instanceof SyntaxError;
        if (safe || unknown) retryAt = now() + 60000;
        if (!safe) throw e;
      }
    }
    await beforeFallback();
    return attempt("brevo", {
      ...t,
      sender: t.sender.replace(/@.*/, "@bulletin.schoolsai.work"),
    });
  };
}
const route = createRouter();
export async function tick(provider, send = deliver) {
  const work = await db.begin(async (q) => {
    const [t] =
      await q`select * from tenants t where status='active' and verified and blocked_until<=now()
 and exists(select from jobs j where tenant_id=t.id and status='queued' and due<=now())
 order by last_turn limit 1 for update skip locked`;
    if (!t) return;
    const [usage] =
      await q`select count(*) monthly,count(*) filter(where started>=date_trunc('day',now())) daily from jobs where tenant_id=${t.id} and started>=date_trunc('month',now())`;
    if (usage.monthly >= t.monthly_limit || usage.daily >= t.daily_limit) {
      await q`update tenants set blocked_until=date_trunc('day',now())+interval '1 day' where id=${t.id}`;
      return;
    }
    const [j] =
      await q`select j.*,r.data,r.email,r.status consent from jobs j join resources r on r.tenant_id=j.tenant_id and r.id=j.contact where j.tenant_id=${t.id} and j.status='queued' and j.due<=now() order by j.due limit 1 for update of j,r`;
    if (!j) return;
    await q`update tenants set last_turn=clock_timestamp() where id=${t.id}`;
    if (j.campaign)
      await q`update resources set status='sending' where tenant_id=${t.id} and id=${j.campaign} and status='queued'`;
    if (j.consent !== "subscribed")
      await q`update jobs set status='skipped' where tenant_id=${t.id} and id=${j.id}`;
    else
      await q`update jobs set status='sending',started=now(),provider=${t.provider || provider} where tenant_id=${t.id} and id=${j.id}`;
    return { t, j };
  });
  if (!work) return;
  const { t, j } = work;
  let status = "skipped",
    remote = null;
  if (j.consent === "subscribed") {
    try {
      remote = await route(t.provider || provider, t, j, send, async () => {
        const [updated] =
          await db`update jobs j set provider='brevo' from tenants t,resources r where j.tenant_id=${t.id} and j.id=${j.id} and j.status='sending' and j.provider='resend' and t.id=j.tenant_id and t.sender=${t.sender} and t.verified and t.status='active' and r.tenant_id=t.id and r.id=j.contact and r.status='subscribed' returning j.id`;
        if (!updated) throw Error("fallback cancelled");
        console.warn("Resend fallback to Brevo", j.id);
      });
      if (!remote) throw Error();
      status = "sent";
    } catch {
      status = "failed";
      remote = null;
      console.error("delivery failed", j.id);
    }
  }
  await db.begin(async (q) => {
    await q`select id from tenants where id=${t.id} for update`;
    await q`update jobs set status=${status},remote_id=${remote} where tenant_id=${t.id} and id=${j.id}`;
    await record(q, j, status);
    if (j.campaign)
      await q`update resources set status='completed' where tenant_id=${t.id} and id=${j.campaign} and status='sending' and not exists(select from jobs where tenant_id=${t.id} and campaign=${j.campaign} and status in ('queued','sending'))`;
  });
  return j.id;
}
