import { install } from "./management.js";
import express from "express";
import { Webhook } from "svix";
import { z } from "zod";
import { db, hash } from "./db.js";
import { record } from "./worker.js";
import { token, render } from "./mail.js";
const env = process.env;
export const app = express();
const email = z.email().toLowerCase(),
  name = z.string().min(1).max(200);
const vars = z.record(z.string(), z.unknown());
const fields = {
  tags: z.array(name).default([]),
  attributes: vars.default({}),
};
const contact = z.strictObject({
  email,
  ...fields,
  timezone: name.default("UTC").refine((v) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: v });
      return true;
    } catch {
      return false;
    }
  }),
});
const subject = name,
  html = z.string().min(1).max(100000);
const schemas = {
  contacts: contact,
  templates: z.strictObject({
    name,
    subject_template: subject,
    body_template: html,
    builder_state: vars.optional(),
  }),
  campaigns: z.strictObject({
    name,
    template_id: z.uuid(),
    reply_to: email.optional(),
    segment_filter: z.strictObject(fields).optional(),
    scheduled_at: z.iso.datetime({ offset: true }).optional(),
    local_time: z.iso.datetime({ local: true }).optional(),
  }),
};
function check(ok, status = 400) {
  if (!ok) throw Object.assign(Error(), { status });
}
async function get(q, t, k, id) {
  const [r] =
    await q`select id,data,status,version from resources where tenant_id=${t} and kind=${k} and id=${z.uuid().parse(id)} and status!='deleted'`;
  check(r, 404);
  return r;
}
function preview(data, v) {
  try {
    return render(data, v, "https://example.invalid/unsubscribe");
  } catch {
    check(false, 422);
  }
}
app.get("/health", async (req, res) => {
  await db`select 1`;
  res.json({ ok: true });
});
app.post(
  "/hooks/:provider",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    const p = req.params.provider;
    let id, event;
    if (p === "resend") {
      let body;
      try {
        new Webhook(env.RESEND_WEBHOOK_SECRET).verify(req.body, req.headers);
      } catch {
        check(false, 401);
      }
      body = JSON.parse(req.body.toString("utf8"));
      check(body?.data?.email_id && typeof body.type === "string");
      id = body.data.email_id;
      event = body.type.replace(/^email\./, "");
      if (event === "bounced" && body.data.bounce?.type === "Transient")
        event = "soft_bounce";
    } else {
      check(
        p === "brevo" &&
          env.BREVO_WEBHOOK_TOKEN &&
          req.headers.authorization === "Bearer " + env.BREVO_WEBHOOK_TOKEN,
        401,
      );
      const b = JSON.parse(req.body);
      id = b["message-id"];
      event =
        {
          hardBounce: "bounced",
          softBounce: "soft_bounce",
          hard_bounce: "bounced",
          spam: "complained",
          click: "clicked",
          unique_opened: "opened",
        }[b.event] || b.event;
    }
    if (
      [
        "delivered",
        "opened",
        "clicked",
        "bounced",
        "complained",
        "unsubscribed",
      ].includes(event)
    ) {
      const [j] =
        await db`select * from jobs where provider=${p} and remote_id=${name.parse(id)}`;
      check(j, 503);
      await db.begin((q) => record(q, j, event));
    }
    res.sendStatus(204);
  },
);
app.use(
  express.json({ limit: "2mb" }),
  express.urlencoded({ extended: false }),
);
app.all("/u/:t/:id/:sig", async (req, res) => {
  const { t, id, sig } = req.params;
  check(token(t, id) === sig, 404);
  if (req.method === "GET")
    return res.send(
      '<form method="post"><button name="List-Unsubscribe" value="One-Click">Hủy đăng ký</button></form>',
    );
  check(
    req.method === "POST" && req.body?.["List-Unsubscribe"] === "One-Click",
  );
  const [j] = await db`select * from jobs where tenant_id=${t} and id=${id}`;
  check(j, 404);
  await db.begin((q) => record(q, j, "unsubscribed"));
  res.send("Đã hủy đăng ký.");
});
app.use("/v1", async (req, res, next) => {
  res.set("Cache-Control", "no-store").vary("Origin");
  const origin = req.get("Origin");
  if (
    ["https://chat.schoolsai.work", "https://dashpkc.pages.dev"].includes(
      origin,
    )
  ) {
    res.set({
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Headers":
        "Content-Type, Authorization, X-Workspace",
      "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    });
    if (req.method === "OPTIONS") return res.sendStatus(204);
  }
  const token = req.get("Authorization")?.match(/^PocketBase (\S+)$/)?.[1];
  if (!token) return next();
  const workspace = decodeURIComponent(req.get("X-Workspace") || "");
  check(workspace && workspace.length <= 200, 403);
  async function pb(path, method = "GET", retry = true) {
    try {
      const r = await fetch(
        "https://pkb.schoolsai.work/api/collections/" + path,
        {
          method,
          headers: { Authorization: token },
          redirect: "error",
          signal: AbortSignal.timeout(8000),
        },
      );
      check(r.ok, r.status === 401 ? 401 : 403);
      return await r.json();
    } catch (e) {
      if (retry && !e.status) return pb(path, method, false);
      throw e;
    }
  }
  const { record } = await pb("tenants/auth-refresh", "POST");
  check(/^[a-zA-Z0-9]+$/.test(record?.id), 401);
  const filter = 'account = "' + record.id + '" && status = "active"';
  const { items } = await pb(
    "tenant_memberships/records?perPage=500&filter=" +
      encodeURIComponent(filter),
  );
  check(
    items.some(
      (m) =>
        m.account === record.id &&
        m.tenant === workspace &&
        m.status === "active" &&
        ["owner", "admin"].includes(m.role),
    ),
    403,
  );
  const sender =
    "school-" + hash(workspace).slice(0, 16) + "@news.schoolsai.work";
  const [tenant] =
    await db`insert into tenants(workspace,name,sender,verified) values(${workspace},${workspace},${sender},false) on conflict(workspace) do update set name=excluded.name returning id,status,verified`;
  check(req.method === "GET" || tenant.status === "active", 403);
  req.t = tenant.id;
  req.verified = env.ENABLE_SEND === "true" && tenant.verified;
  req.dashboard = true;
  req.account = record.id;
  req.owner = items.some(
    (m) =>
      m.account === record.id &&
      m.tenant === workspace &&
      m.status === "active" &&
      m.role === "owner",
  );
  req.platform =
    workspace === "nhantin" &&
    req.owner &&
    !!(await db`select 1 from platform_admin where account=${record.id}`)[0];
  next();
});
app.use("/v1", async (req, res, next) => {
  if (req.t) return next();
  const key = req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
  check(key, 401);
  const [a] =
    await db`select t.id,t.status,t.verified,k.scopes from tenants t join api_keys k on t.id=k.tenant_id where k.hash=${hash(key)} and revoked_at is null and protocol='rest' and (expires_at is null or expires_at>now())`;
  check(a, 401);
  const kind = req.path.split("/")[1].toLowerCase();
  if (kind === "campaigns" && req.path.toLowerCase().includes("/launch"))
    check(a.scopes.includes("send") || a.scopes.includes("campaigns:*"), 403);
  const scope =
    kind === "templates" && req.path.endsWith("/preview")
      ? "templates:read"
      : kind === "emails"
        ? "send"
        : kind + ":" + (req.method === "GET" ? "read" : "write");
  check(a.scopes.includes(scope) || a.scopes.includes(kind + ":*"), 403);
  check(req.method === "GET" || a.status === "active", 403);
  req.t = a.id;
  req.verified = a.verified;
  next();
});
install(app, { check, schemas, preview, get });
app.post("/v1/emails/send", async (req, res) => {
  check(req.verified, 403);
  const t = req.t,
    b = z
      .strictObject({
        to: email,
        template_id: z.uuid().optional(),
        variables: vars.optional(),
        subject: subject.optional(),
        html: html.optional(),
        text: html.optional(),
        reply_to: email.optional(),
      })
      .parse(req.body);
  const [c] =
    await db`select id,status from resources where tenant_id=${t} and email=${b.to} and kind='contacts'`;
  check(c?.status === "subscribed", 409);
  if (b.template_id)
    Object.assign(b, (await get(db, t, "templates", b.template_id)).data);
  else check(b.html && b.subject);
  preview(b, b.variables);
  const [j] =
    await db`insert into jobs(tenant_id,contact,payload) values(${t},${c.id},${db.json(b)}) returning id`;
  res.status(202).json({ message_id: j.id });
});
app.post("/v1/templates/:id/preview", async (req, res) =>
  res.json(
    preview(
      (await get(db, req.t, "templates", req.params.id)).data,
      req.body?.variables || {},
    ),
  ),
);
app.post("/v1/campaigns/:id/launch", async (req, res) => {
  check(req.verified, 403);
  const t = req.t,
    id = req.params.id;
  const count = await db.begin(async (q) => {
    const [tenant] =
      await q`select status from tenants where id=${t} for update`;
    check(tenant.status === "active", 403);
    const { data: b } = await get(q, t, "campaigns", id);
    const changed =
      await q`update resources set status='queued' where tenant_id=${t} and id=${id} and status='draft'`;
    check(changed.count, 409);
    const p = (await get(q, t, "templates", b.template_id)).data;
    if (b.reply_to) p.reply_to = b.reply_to;
    const jobs =
      await q`insert into jobs(tenant_id,campaign,contact,payload,due)
 select tenant_id,${id},id,${q.json(p)},coalesce(${b.local_time || null}::timestamp at time zone (data->>'timezone'),${b.scheduled_at || null}::timestamptz,now())
 from resources where tenant_id=${t} and kind='contacts' and status='subscribed' and data @> ${q.json(b.segment_filter || {})}`;
    check(jobs.count, 422);
    return jobs.count;
  });
  res.status(202).json({ count });
});
app.get("/v1/analytics", async (req, res) => {
  const rows =
    await db`select event,count(*)::int n from events where tenant_id=${req.t} group by event`;
  const counts = Object.fromEntries(rows.map((r) => [r.event, r.n]));
  res.json({
    counts,
    sending: Boolean(req.verified && env.ENABLE_SEND === "true"),
    ...(
      await db`select sender,daily_limit,monthly_limit,status from tenants where id=${req.t}`
    )[0],
    jobs: await db`select status,count(*)::int n from jobs where tenant_id=${req.t} group by status`,
    rates: Object.fromEntries(
      [
        "delivered",
        "opened",
        "clicked",
        "bounced",
        "unsubscribed",
        "complained",
      ].map((k) => [k, counts.sent ? (counts[k] || 0) / counts.sent : 0]),
    ),
  });
});
app.post("/v1/contacts/bulk", async (req, res) => {
  const data = z.array(contact).min(1).max(1000).parse(req.body.contacts);
  const r =
    await db`insert into resources(tenant_id,kind,status,data) select ${req.t},'contacts','subscribed',value from jsonb_array_elements(${db.json(data)}::jsonb) on conflict(tenant_id,email) do update set data=excluded.data,version=resources.version+1`;
  res.json({ count: r.count });
});
for (const [kind, schema] of Object.entries(schemas)) {
  const path = "/v1/" + kind,
    item = path + "/:id";
  app.get(path, async (req, res) =>
    res.json(
      await db`select id,data,status,version from resources where tenant_id=${req.t} and kind=${kind} and status!='deleted' order by id limit 100 offset ${z.coerce
        .number()
        .int()
        .nonnegative()
        .parse(req.query.offset || 0)}`,
    ),
  );
  app.get(item, async (req, res) =>
    res.json(await get(db, req.t, kind, req.params.id)),
  );
  async function save(req, res) {
    const t = req.t,
      data = schema.parse(req.body);
    if (kind === "templates") preview(data, {});
    if (kind === "campaigns") {
      check(!(data.local_time && data.scheduled_at));
      await get(db, t, "templates", data.template_id);
    }
    if (!req.params.id) {
      const [r] =
        await db`insert into resources(tenant_id,kind,data,status) values(${t},${kind},${db.json(data)},${kind === "contacts" ? "subscribed" : "draft"}) returning id,version`;
      return res.status(201).json(r);
    }
    const old = await get(db, t, kind, req.params.id);
    check(old.data.email === data.email, 409);
    const [r] =
      await db`update resources set data=${db.json(data)},version=version+1 where tenant_id=${t} and id=${old.id} and status in ('draft','subscribed') returning id,version`;
    check(r, 409);
    res.json(r);
  }
  app.post(path, save);
  app.put(item, save);
  app.delete(item, async (req, res) => {
    const old = await get(db, req.t, kind, req.params.id);
    const r =
      await db`update resources set status='deleted' where tenant_id=${req.t} and id=${old.id} and status in ('draft','subscribed','unsubscribed','bounced','complained','completed')`;
    check(r.count, 409);
    res.sendStatus(204);
  });
}
app.use((e, req, res, next) => {
  const status =
    e instanceof z.ZodError ? 400 : e.code === "23505" ? 409 : e.status || 500;
  if (status === 500) console.error(e.code || e.name);
  res.status(status).json({ error: status });
});
