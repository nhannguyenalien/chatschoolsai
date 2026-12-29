import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { db, hash, migrate } from "./db.js";
import { app } from "./api.js";
import { tick } from "./worker.js";
import { token, render } from "./mail.js";
test(
  "isolated API, scheduling, fair dispatch and suppression",
  {
    skip: process.env.PGDATABASE !== "mail_test" || !!process.env.DATABASE_URL,
  },
  async (t) => {
    process.env.UNSUB_SECRET = randomUUID();
    process.env.BREVO_WEBHOOK_TOKEN = randomUUID();
    const server = app.listen(0, "127.0.0.1");
    t.after(async () => {
      server.close();
      await db.end();
    });
    await migrate();
    const realFetch = global.fetch,
      workspace = randomUUID();
    try {
      global.fetch = async (url) =>
        Response.json(
          url.endsWith("auth-refresh")
            ? { record: { id: "account1" } }
            : {
                items: [
                  {
                    account: "account1",
                    tenant: workspace,
                    status: "active",
                    role: "owner",
                  },
                ],
              },
        );
      const request = (space, method = "GET") =>
        realFetch(
          "http://127.0.0.1:" + server.address().port + "/v1/analytics",
          {
            method,
            headers: {
              Authorization: "PocketBase test",
              "X-Workspace": space,
              Origin: "https://chat.schoolsai.work",
            },
          },
        );
      assert.equal((await request(workspace, "OPTIONS")).status, 204);
      assert.equal((await request("other")).status, 403);
      const res = await request(workspace);
      assert.equal(res.status, 200);
      assert.equal((await res.json()).sending, false);
      const call = (path, body, key, method = body ? "POST" : "GET") =>
        realFetch("http://127.0.0.1:" + server.address().port + path, {
          method,
          headers: {
            Authorization: key ? "Bearer " + key : "PocketBase test",
            "X-Workspace": workspace,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        });
      const create = (protocol, scopes) =>
        call("/v1/manage/keys", { protocol, label: "test", days: 1, scopes });
      assert.equal((await create("mcp", ["send"])).status, 400);
      const info = await (await call("/v1/manage")).json();
      assert.deepEqual(info.tenants, []);
      assert.equal(
        (await call("/v1/manage/tenants/" + randomUUID(), {}, null, "PUT"))
          .status,
        403,
      );
      const { key } = await (
        await create(
          "mcp",
          info.scopes.filter((x) => x !== "send"),
        )
      ).json();
      const rest = (
        await (await create("rest", ["quota:read", "campaigns:write"])).json()
      ).key;
      const rpc = async (method, params) =>
        (
          await call("/mcp", { method, params, id: 1, jsonrpc: "2.0" }, key)
        ).json();
      assert.equal(
        (await rpc("initialize")).result.serverInfo.name,
        "ChatSchoolAI Email",
      );
      assert.equal((await rpc("tools/list")).result.tools.length, 12);
      assert.ok(
        (await rpc("tools/call", { name: "email_get_quota" })).result.content,
      );
      const { listMcpTools, callMcpTool } =
        await import("../../worker-chat-d/knowledge-worker/src/integrations/mcpClient.js");
      const endpoint = {
        url: "http://127.0.0.1:" + server.address().port + "/mcp",
        headers: { Authorization: "Bearer " + key },
      };
      assert.equal((await listMcpTools(endpoint, realFetch)).length, 12);
      const invoke = async (name, args) =>
        JSON.parse(await callMcpTool(endpoint, realFetch, name, args));
      assert.equal((await invoke("email_get_quota", {})).today, 0);
      const template = await invoke("email_create_template", {
        name: "Demo",
        subject_template: "Hello",
        body_template: "Hello",
      });
      const campaign = await invoke("email_create_campaign", {
        name: "Demo",
        template_id: template.id,
      });
      const approval = await invoke("email_launch_campaign", {
        id: campaign.id,
      });
      assert.equal(approval.sent, false);
      assert.equal(approval.approval_required, true);
      assert.equal(
        (await db`select status from resources where id=${campaign.id}`)[0]
          .status,
        "draft",
      );
      assert.equal((await call("/v1/quota", undefined, key)).status, 401);
      assert.equal((await call("/v1/quota", undefined, rest)).status, 200);
      assert.equal((await call("/mcp", {}, rest)).status, 401);
      const k = (await (await call("/v1/manage")).json()).keys.find(
        (k) => k.protocol === "mcp",
      );
      assert.equal(
        (await call("/v1/manage/keys/" + k.id, undefined, null, "DELETE"))
          .status,
        204,
      );
      assert.equal((await call("/mcp", {}, key)).status, 401);
    } finally {
      global.fetch = realFetch;
    }

    const keys = [randomUUID(), randomUUID()],
      ids = [];
    for (const key of keys) {
      const [r] =
        await db`insert into tenants(name,sender,verified) values('test',${key + "@example.org"},true) returning id`;
      ids.push(r.id);
      await db`insert into api_keys values(${hash(key)},${r.id},array['send','contacts:*','templates:*','campaigns:*'],null)`;
    }
    async function call(i, path, body, status = 201) {
      const res = await fetch(
        "http://127.0.0.1:" + server.address().port + path,
        {
          method: body ? "POST" : "GET",
          headers: {
            authorization:
              "Bearer " + (keys[i] || process.env.BREVO_WEBHOOK_TOKEN),
            "content-type": "application/json",
          },
          body: body ? JSON.stringify(body) : undefined,
        },
      );
      assert.equal(res.status, status, path + " " + res.status);
      return res.json().catch(() => null);
    }
    const to = "test@example.org";
    const a = await call(0, "/v1/contacts", { email: to, tags: ["A"] });
    await call(1, "/v1/contacts/" + a.id, null, 404);
    const tpl = await call(0, "/v1/templates", {
      name: "demo",
      subject_template: "Hello",
      body_template: "{{#each courses}}{{this}}{{/each}}",
    });
    const preview = await call(
      0,
      "/v1/templates/" + tpl.id + "/preview",
      { variables: { courses: ["<tag>"] } },
      200,
    );
    assert.match(preview.html, /&lt;tag&gt;/);
    await call(1, "/v1/contacts", { email: to });
    await call(1, "/v1/emails/send", { to, template_id: tpl.id }, 404);
    const c = await call(0, "/v1/campaigns", {
      name: "demo",
      template_id: tpl.id,
      segment_filter: { tags: ["A"] },
      local_time: "2020-01-01T08:00:00",
    });
    await call(0, "/v1/campaigns/" + c.id + "/launch", {}, 202);
    await call(0, "/v1/campaigns/" + c.id + "/launch", {}, 409);
    await db`insert into jobs(tenant_id,contact,payload) select ${ids[0]},${a.id},'{}' from generate_series(1,10000)`;
    const send = async (p, t, j) => {
      render(j.payload, {}, "https://example.org");
      return j.id;
    };
    const first = await tick("brevo", send);
    const start = Date.now();
    const b = await call(
      1,
      "/v1/emails/send",
      { to, subject: "Hello", html: "Hi" },
      202,
    );
    assert.equal(await tick("brevo", send), b.message_id);
    console.log("B latency ms", Date.now() - start);
    assert(Date.now() - start < 5000);
    await call(
      1,
      "/u/" + ids[1] + "/" + b.message_id + "/" + token(ids[1], b.message_id),
      { "List-Unsubscribe": "One-Click" },
      200,
    );
    await call(1, "/v1/contacts/bulk", { contacts: [{ email: to }] }, 200);
    await call(1, "/v1/emails/send", { to, subject: "Hello", html: "Hi" }, 409);
    await call(0, "/v1/emails/send", { to, template_id: tpl.id }, 202);
    await call(2, "/hooks/brevo", { event: "spam", "message-id": first }, 204);
    const states =
      await db`select id,status from tenants where id in ${db(ids)}`;
    assert.equal(states.find((x) => x.id === ids[0]).status, "suspended");
    assert.equal(states.find((x) => x.id === ids[1]).status, "active");
  },
);
test("tenant templates allow escaped paths only", () => {
  const apply = (html) =>
    render(
      { html, subject: "Hello" },
      { student: { name: "<a>" } },
      "https://example.org",
    );
  assert.match(apply("{{student.name}}").html, /&lt;a&gt;/);
  assert.throws(() => apply("{{#each student}}{{this}}{{/each}}"));
  assert.throws(() => apply("{{{student.name}}}"));
});

test("Resend verifies raw payload before decoding", async (t) => {
  const { Webhook } = await import("svix");
  const key = "whsec_" + Buffer.from(randomUUID()).toString("base64");
  process.env.RESEND_WEBHOOK_SECRET = key;
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => {
    server.close();
    delete process.env.RESEND_WEBHOOK_SECRET;
  });
  const body = JSON.stringify({
    type: "email.sent",
    data: { email_id: "example" },
  });
  const now = new Date();
  const headers = {
    "Content-Type": "application/json",
    "svix-id": "example",
    "svix-timestamp": String(Math.floor(+now / 1000)),
    "svix-signature": new Webhook(key).sign("example", now, body),
  };
  const post = (payload) =>
    fetch("http://127.0.0.1:" + server.address().port + "/hooks/resend", {
      method: "POST",
      headers,
      body: payload,
    });
  assert.equal((await post(body)).status, 204);
  assert.equal((await post(body + " ")).status, 401);
});
