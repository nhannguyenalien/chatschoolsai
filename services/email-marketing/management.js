import swagger from "swagger-ui-express";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { db, hash } from "./db.js";
const scopes = [
  "analytics:read",
  "quota:read",
  "contacts:read",
  "contacts:write",
  "templates:read",
  "templates:write",
  "campaigns:read",
  "campaigns:write",
  "send",
];
const keySchema = z.strictObject({
  label: z.string().trim().min(1).max(80),
  protocol: z.enum(["rest", "mcp"]),
  scopes: z.array(z.enum(scopes)).min(1).max(9),
  days: z.number().int().min(1).max(365),
});
const quota = async (t) =>
  (
    await db`select daily_limit,monthly_limit, count(started) filter(where started>=date_trunc('day',now()))::int today,count(started)::int this_month from tenants t left join jobs j on j.tenant_id=t.id and started>=date_trunc('month',now()) where t.id=${t} group by t.id`
  )[0];
const env = process.env;
const providers = () => [
  ...(env.RESEND_API_KEY && env.RESEND_WEBHOOK_SECRET ? ["resend"] : []),
  ...(env.BREVO_API_KEY && env.BREVO_WEBHOOK_TOKEN ? ["brevo"] : []),
];
export function install(app, { check, schemas, preview, get }) {
  const uuid = z.uuid(),
    page = z.strictObject({
      offset: z.number().int().nonnegative().default(0),
    }),
    empty = z.strictObject({});
  const list = (kind) => async (t, b) =>
    db`select id,status,data,version from resources where tenant_id=${t} and kind=${kind} and status!='deleted' order by id limit 20 offset ${b.offset}`;
  const draft = (kind) => async (t, b) => {
    if (kind === "templates") preview(b, {});
    else {
      await get(db, t, "templates", b.template_id);
      check(!(b.scheduled_at && b.local_time));
    }
    return (
      await db`insert into resources(tenant_id,kind,data) values(${t},${kind},${db.json(b)}) returning id,status`
    )[0];
  };
  const review = async (t, id, to) => {
    const template = await get(db, t, "templates", id);
    if (to) {
      const [c] =
        await db`select status from resources where tenant_id=${t} and email=${to}`;
      check(c?.status === "subscribed", 409);
    }
    return {
      sent: false,
      approval_required: true,
      template: template.data.name,
      to,
      url:
        "https://chat.schoolsai.work/email#" +
        (to ? "test/" + id + "/" + encodeURIComponent(to) : "campaigns"),
    };
  };
  const tools = {
    email_get_quota: ["quota:read", "Hạn mức và mức sử dụng UTC", empty, quota],
    email_get_analytics: [
      "analytics:read",
      "Thống kê sự kiện",
      empty,
      async (t) =>
        db`select event,count(*)::int n from events where tenant_id=${t} group by event`,
    ],
    email_list_contacts: [
      "contacts:read",
      "Danh sách người nhận, 20 dòng",
      page,
      list("contacts"),
    ],
    email_list_templates: [
      "templates:read",
      "Danh sách mẫu",
      page,
      list("templates"),
    ],
    email_list_campaigns: [
      "campaigns:read",
      "Danh sách chiến dịch",
      page,
      list("campaigns"),
    ],
    email_import_contacts: [
      "contacts:write",
      "Chỉ nhập khi có sự đồng ý. Không đăng ký lại người đã hủy.",
      z.strictObject({
        consent: z.literal(true),
        contacts: z.array(schemas.contacts).min(1).max(1000),
      }),
      async (t, b) => ({
        added: (
          await db`insert into resources(tenant_id,kind,status,data) select ${t},'contacts','subscribed',value from jsonb_array_elements(${db.json(b.contacts)}::jsonb) on conflict(tenant_id,email) do nothing`
        ).count,
      }),
    ],
    email_create_template: [
      "templates:write",
      "Tạo mẫu HTML",
      schemas.templates,
      draft("templates"),
    ],
    email_preview_template: [
      "templates:read",
      "Xem trước mẫu",
      z.strictObject({
        id: uuid,
        variables: z.record(z.string(), z.unknown()).optional(),
      }),
      async (t, b) =>
        preview((await get(db, t, "templates", b.id)).data, b.variables || {}),
    ],
    email_create_campaign: [
      "campaigns:write",
      "Tạo bản nháp, không gửi",
      schemas.campaigns,
      draft("campaigns"),
    ],
    email_schedule_campaign: [
      "campaigns:write",
      "Tạo bản nháp có lịch, cần duyệt",
      schemas.campaigns.extend({
        scheduled_at: z.iso.datetime({ offset: true }),
      }),
      draft("campaigns"),
    ],
    email_send_test: [
      "templates:read",
      "Lấy liên kết duyệt gửi thử, chưa gửi",
      z.strictObject({ template_id: uuid, to: z.email().toLowerCase() }),
      async (t, b) => review(t, b.template_id, b.to),
    ],
    email_launch_campaign: [
      "campaigns:read",
      "Yêu cầu duyệt thủ công trong ChatSchoolAI, không tự gửi",
      z.strictObject({ id: uuid }),
      async (t, b) => {
        const c = await get(db, t, "campaigns", b.id);
        check(c.status === "draft", 409);
        return {
          approval_required: true,
          sent: false,
          name: c.data.name,
          url: "https://chat.schoolsai.work/email#campaign/" + c.id,
        };
      },
    ],
  };
  app.post("/mcp", async (req, res) => {
    res.set("Cache-Control", "no-store");
    check(
      !req.get("Origin") || req.get("Origin") === "https://chat.schoolsai.work",
      403,
    );
    const key = req.get("Authorization")?.match(/^Bearer (\S+)$/)?.[1];
    check(key, 401);
    const [a] =
      await db`select tenant_id,scopes from api_keys join tenants on tenants.id=tenant_id where hash=${hash(key)} and protocol='mcp' and revoked_at is null and expires_at>now() and status='active'`;
    check(a, 401);
    const { method, id, params = {}, jsonrpc } = req.body || {};
    const reply = (result, error) =>
      res.json({ jsonrpc: "2.0", id: id ?? null, result, error });
    const fail = (code, message) => reply(undefined, { code, message });
    if (jsonrpc !== "2.0" || typeof method !== "string")
      return fail(-32600, "Invalid request");
    if (id === undefined) return res.sendStatus(202);
    if (method === "initialize")
      return reply({
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "ChatSchoolAI Email", version: "1.0.0" },
      });
    if (method === "ping") return reply({});
    const allowed = Object.entries(tools).filter(([, v]) =>
      a.scopes.includes(v[0]),
    );
    if (method === "tools/list")
      return reply({
        tools: allowed.map(([name, [, description, s]]) => ({
          name,
          description,
          inputSchema: z.toJSONSchema(s, { io: "input", target: "draft-7" }),
        })),
      });
    if (method !== "tools/call") return fail(-32601, "Unknown method");
    const op = allowed.find(([n]) => n === params?.name)?.[1];
    if (!op) return fail(-32602, "Tool unavailable");
    try {
      const data = await op[3](
        a.tenant_id,
        op[2].parse(params.arguments ?? {}),
      );
      return reply({ content: [{ type: "text", text: JSON.stringify(data) }] });
    } catch (e) {
      return reply({
        isError: true,
        content: [
          {
            type: "text",
            text:
              "Request rejected (" +
              (e.status || (e instanceof z.ZodError ? 400 : 500)) +
              ")",
          },
        ],
      });
    }
  });
  app.get("/v1/quota", async (req, res) => res.json(await quota(req.t)));
  app.use("/v1/manage", (req, res, next) => {
    check(req.dashboard, 403);
    next();
  });
  app.get("/v1/manage", async (req, res) =>
    res.json({
      account: req.account,
      owner: req.owner,
      scopes,
      usage: await quota(req.t),
      providers: providers(),
      keys: await db`select id,label,protocol,scopes,expires_at from api_keys where tenant_id=${req.t} and revoked_at is null order by created_at desc`,
      tenants: req.platform
        ? await db`select id,name,verified,status,daily_limit,monthly_limit,coalesce(provider,${env.MAIL_PROVIDER || "resend"}) provider from tenants where workspace is not null order by name`
        : [],
    }),
  );
  app.post("/v1/manage/keys", async (req, res) => {
    const b = keySchema.parse(req.body);
    check(b.protocol === "rest" || !b.scopes.includes("send"));
    const key =
      "cs_" + b.protocol + "_" + randomBytes(32).toString("base64url");
    await db`insert into api_keys(hash,tenant_id,label,protocol,scopes,expires_at) values(${hash(key)},${req.t},${b.label},${b.protocol},${b.scopes},now()+${b.days}::int*interval '1 day')`;
    res.set("Cache-Control", "no-store").status(201).json({ key });
  });
  app.delete("/v1/manage/keys/:id", async (req, res) => {
    const r =
      await db`update api_keys set revoked_at=now() where tenant_id=${req.t} and id=${uuid.parse(req.params.id)} and revoked_at is null`;
    check(r.count, 404);
    res.sendStatus(204);
  });
  app.put("/v1/manage/tenants/:id", async (req, res) => {
    check(req.platform, 403);
    const limit = z.number().int().min(1).max(1000000);
    const b = z
      .strictObject({
        daily_limit: limit,
        monthly_limit: limit,
        provider: z.enum(["resend", "brevo"]),
        verified: z.boolean(),
      })
      .parse(req.body);
    check(providers().includes(b.provider) && b.daily_limit <= b.monthly_limit);
    const r =
      await db`update tenants set daily_limit=${b.daily_limit},monthly_limit=${b.monthly_limit},verified=${b.verified},provider=${b.provider},sender=split_part(sender,'@',1)||${b.provider === "brevo" ? "@bulletin.schoolsai.work" : "@news.schoolsai.work"},blocked_until=now() where id=${uuid.parse(req.params.id)} and workspace is not null`;
    check(r.count, 404);
    res.sendStatus(204);
  });
  const paths = {};
  function route(path, method, summary, schema, status = 200) {
    const p = "/v1/" + path;
    paths[p] ??= {};
    paths[p][method] = {
      summary,
      parameters: path.includes("{id}")
        ? [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "string", format: "uuid" },
            },
          ]
        : [],
      ...(schema
        ? {
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: z.toJSONSchema(schema, { io: "input" }),
                },
              },
            },
          }
        : {}),
      responses: {
        [status]: { description: "Success" },
        400: { description: "Invalid input" },
        401: { description: "Invalid key" },
        403: { description: "Insufficient permission" },
        409: { description: "Conflict" },
      },
    };
  }
  for (const [kind, s] of Object.entries(schemas)) {
    route(kind, "get", kind + ":read");
    paths["/v1/" + kind].get.parameters.push({
      in: "query",
      name: "offset",
      schema: { type: "integer", minimum: 0 },
    });
    route(kind, "post", kind + ":write", s, 201);
    route(kind + "/{id}", "get", kind + ":read");
    route(kind + "/{id}", "put", kind + ":write", s);
    route(kind + "/{id}", "delete", kind + ":write", null, 204);
  }
  route(
    "contacts/bulk",
    "post",
    "contacts:write",
    z.object({ contacts: z.array(schemas.contacts).min(1).max(1000) }),
  );
  route(
    "templates/{id}/preview",
    "post",
    "templates:read",
    z.object({ variables: z.record(z.string(), z.unknown()).optional() }),
  );
  route(
    "campaigns/{id}/launch",
    "post",
    "campaigns:write + send • Gửi thật tới nhóm đã đăng ký",
    null,
    202,
  );
  route(
    "emails/send",
    "post",
    "send • Gửi thật, cần template_id hoặc subject và html",
    z.object({
      to: z.email(),
      template_id: uuid.optional(),
      variables: z.record(z.string(), z.unknown()).optional(),
      subject: z.string().optional(),
      html: z.string().optional(),
      text: z.string().optional(),
      reply_to: z.email().optional(),
    }),
    202,
  );
  route("analytics", "get", "analytics:read");
  route("quota", "get", "quota:read");
  app.use(
    "/docs",
    swagger.serve,
    swagger.setup(null, {
      swaggerOptions: {
        url: "/openapi.json",
        validatorUrl: null,
        supportedSubmitMethods: [],
      },
    }),
  );
  app.get("/openapi.json", (req, res) =>
    res.json({
      openapi: "3.1.0",
      info: { title: "ChatSchoolAI Email", version: "1.0.0" },
      servers: [{ url: "https://email-api.schoolsai.work" }],
      paths,
      components: {
        securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
      },
      security: [{ bearer: [] }],
    }),
  );
}
