import Handlebars from "handlebars";
import { createHmac } from "node:crypto";
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
const env = process.env;
export function token(t, id) {
  return createHmac("sha256", env.UNSUB_SECRET)
    .update(t + "/" + id)
    .digest("hex");
}
export function render(p, vars, url) {
  const obj = { ...vars, unsubscribe_url: url };
  const apply = (s) => {
    let budget = 500000,
      steps = 10000;
    const parts = [];
    function append(text) {
      budget -= text.length;
      if (budget < 0) throw Error("oversized render");
      parts.push(text);
    }
    function lookup(ctx, path) {
      if (path?.type !== "PathExpression" || path.depth || path.data)
        throw Error("invalid path");
      for (const key of path.parts)
        ctx = ctx != null && Object.hasOwn(ctx, key) ? ctx[key] : undefined;
      return ctx;
    }
    function walk(nodes, ctx, inside = false) {
      for (const node of nodes) {
        if (--steps < 0) throw Error("template too complex");
        if (node.type === "ContentStatement") append(node.value);
        else if (
          node.type === "MustacheStatement" &&
          node.escaped &&
          !node.params.length &&
          !node.hash
        ) {
          const value = lookup(ctx, node.path);
          if (value != null && typeof value === "object")
            throw Error("scalar required");
          append(Handlebars.escapeExpression(value));
        } else if (
          !inside &&
          node.type === "BlockStatement" &&
          node.path.original === "each" &&
          node.params.length === 1 &&
          !node.inverse &&
          !node.hash
        ) {
          const list = lookup(ctx, node.params[0]) ?? [];
          if (!Array.isArray(list) || list.length > 1000)
            throw Error("invalid list");
          for (const item of list) walk(node.program.body, item, true);
        } else throw Error("unsupported expression");
      }
    }
    walk(Handlebars.parse(s).body, obj);
    return parts.join("");
  };
  const html = apply(p.body_template || p.html);
  const subject = apply(p.subject_template || p.subject);
  if (!subject || /[\r\n]/.test(subject) || html.length > 500000)
    throw Error("invalid render");
  return {
    subject,
    html:
      html +
      '<footer><a href="' +
      url +
      '">Hủy đăng ký / Unsubscribe</a></footer>',
    ...(p.text ? { text: apply(p.text) + "\n" + url } : {}),
  };
}
export async function deliver(provider, t, j) {
  const url =
    env.PUBLIC_URL + "/u/" + t.id + "/" + j.id + "/" + token(t.id, j.id);
  const p = j.payload;
  const { subject, html, text } = render(
    p,
    { ...j.data.attributes, ...p.variables },
    url,
  );
  const headers = {
    "List-Unsubscribe": "<" + url + ">",
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  };
  const reply = p.reply_to;
  if (provider === "ses") {
    const result = await new SESv2Client({ maxAttempts: 1 }).send(
      new SendEmailCommand({
        FromEmailAddress: t.sender,
        Destination: { ToAddresses: [j.email] },
        ReplyToAddresses: reply ? [reply] : [],
        ConfigurationSetName: env.SES_CONFIGURATION_SET,
        EmailTags: [{ Name: "tenant_id", Value: t.id }],
        Content: {
          Simple: {
            Subject: { Data: subject },
            Body: {
              Html: { Data: html },
              ...(text ? { Text: { Data: text } } : {}),
            },
            Headers: Object.entries(headers).map(([Name, Value]) => ({
              Name,
              Value,
            })),
          },
        },
      }),
    );
    return result.MessageId;
  }
  const brevo = provider === "brevo";
  if (!brevo && provider !== "resend") throw Error("provider");
  const res = await fetch(
    brevo
      ? "https://api.brevo.com/v3/smtp/email"
      : "https://api.resend.com/emails",
    {
      method: "POST",
      signal: AbortSignal.timeout(10000),
      headers: {
        "Content-Type": "application/json",
        ...(brevo
          ? { "api-key": env.BREVO_API_KEY }
          : {
              Authorization: "Bearer " + env.RESEND_API_KEY,
              "Idempotency-Key": j.id,
            }),
      },
      body: JSON.stringify(
        brevo
          ? {
              sender: { email: t.sender },
              to: [{ email: j.email }],
              subject,
              htmlContent: html,
              textContent: text,
              headers,
              replyTo: reply ? { email: reply } : undefined,
            }
          : {
              from: t.sender,
              to: [j.email],
              subject,
              html,
              text,
              headers,
              reply_to: reply,
            },
      ),
    },
  );
  if (!res.ok)
    throw Object.assign(Error("provider " + res.status), {
      providerStatus: res.status,
    });
  const body = await res.json();
  return brevo ? body.messageId : body.id;
}
