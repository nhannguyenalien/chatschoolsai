(async () => {
  await requireAuth();
  if (!window.AUTH_USER) return;
  renderSidebar(AUTH_USER);
  const el = (id) => document.getElementById(id),
    labels = {
      campaigns: "Chiến dịch",
      contacts: "Người nhận",
      templates: "Mẫu thư",
    },
    split = (s) =>
      s
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean);
  let tab = "campaigns",
    offset = 0,
    active = false,
    busy = false;
  el("space").textContent = window.TENANT;
  function button(
    parent,
    label,
    fn,
    style = "btn btn-outline-secondary btn-sm",
  ) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = style;
    b.textContent = label;
    b.onclick = () => run(fn);
    parent.append(b);
    return b;
  }
  async function run(fn) {
    if (busy) return;
    busy = true;
    el("error").textContent = el("notice").textContent = "";
    try {
      await fn();
    } catch (e) {
      const target = el(el("box").open ? "error" : "notice");
      target.textContent = e.message;
      target.classList.add("text-danger");
    } finally {
      busy = false;
    }
  }
  async function api(path, body, method = body ? "POST" : "GET") {
    const r = await fetch("https://email-api.schoolsai.work/v1/" + path, {
      method,
      headers: {
        Authorization: "PocketBase " + PB.authStore.token,
        "X-Workspace": encodeURIComponent(window.TENANT),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!r.ok)
      throw Error(
        {
          401: "Vui lòng đăng nhập lại.",
          403: "Cần quyền chủ sở hữu hoặc quản trị viên và workspace được phép thực hiện thao tác này.",
          409: "Dữ liệu trùng, trạng thái đã thay đổi hoặc người nhận chưa đăng ký.",
          422: "Kiểm tra mẫu thư và nhóm người nhận đủ điều kiện.",
          400: "Kiểm tra địa chỉ, ngày giờ và các trường đã nhập.",
        }[r.status] || "Không thể tải dữ liệu (" + r.status + ")",
      );
    return r.status === 204 ? null : r.json();
  }
  function modal(title, html, submit, label = "Lưu") {
    el("title").textContent = title;
    el("fields").innerHTML = html;
    el("save").hidden = !submit;
    el("save").textContent = label;
    el("editor").onsubmit = (e) => {
      e.preventDefault();
      if (submit)
        run(async () => {
          const msg = await submit(Object.fromEntries(new FormData(e.target)));
          el("box").close();
          await load();
          el("notice").classList.remove("text-danger");
          el("notice").textContent = msg || "Đã lưu.";
        });
    };
    el("box").showModal();
  }
  el("close").onclick = () => el("box").close();
  const input = (key, title, type = "text", required = true) =>
    "<label>" +
    title +
    '<input class="form-control" name="' +
    key +
    '" type="' +
    type +
    '" ' +
    (required ? "required" : "") +
    "></label>";
  const tags = input("tags", "Nhãn, phân cách bằng dấu phẩy", "text", false);
  async function edit(row) {
    const d = row?.data || {},
      path = tab + (row ? "/" + row.id : "");
    const save = (data) => api(path, data, row ? "PUT" : "POST");
    if (tab === "contacts") {
      modal(
        "Người nhận",
        input("email", "Email", "email") +
          input("name", "Tên hiển thị", "text", false) +
          tags +
          '<label><input required type="checkbox"> Người nhận đã đồng ý nhận email.</label>',
        async (f) => {
          await save({
            ...d,
            email: f.email,
            attributes: { ...d.attributes, name: f.name },
            tags: split(f.tags),
          });
        },
      );
      el("editor").elements.email.readOnly = !!row;
    } else if (tab === "templates") {
      modal(
        "Mẫu thư",
        input("name", "Tên mẫu") +
          input("subject_template", "Tiêu đề thư") +
          '<label>Nội dung HTML<textarea required class="form-control" rows="9" name="body_template"></textarea></label><p>Dùng {{name}} để chèn tên. Hệ thống tự thêm liên kết hủy đăng ký.</p>',
        async (f) => {
          await save(f);
        },
      );
    } else {
      let templates = [],
        page;
      do {
        page = await api("templates?offset=" + templates.length);
        templates.push(...page);
      } while (page.length === 100);
      if (!templates.length)
        throw Error("Hãy tạo mẫu thư trước khi tạo chiến dịch.");
      modal(
        "Bản nháp chiến dịch",
        input("name", "Tên chiến dịch") +
          '<label>Mẫu thư<select required class="form-select" name="template_id"></select></label>' +
          tags +
          "<p>Để trống để gửi cho tất cả người đã đăng ký. Nếu có nhiều nhãn, người nhận cần có đủ các nhãn.</p>" +
          input("reply_to", "Email nhận phản hồi", "email", false) +
          input(
            "scheduled_at",
            "Hẹn giờ theo giờ máy · để trống để gửi khi phát hành",
            "datetime-local",
            false,
          ),
        async (f) => {
          await save({
            name: f.name,
            template_id: f.template_id,
            segment_filter: { tags: split(f.tags) },
            reply_to: f.reply_to || undefined,
            scheduled_at: f.scheduled_at
              ? new Date(f.scheduled_at).toISOString()
              : undefined,
          });
        },
        "Lưu bản nháp",
      );
      const select = el("editor").elements.template_id;
      templates.forEach((t) => select.add(new Option(t.data.name, t.id)));
    }
    const time = d.scheduled_at && new Date(d.scheduled_at);
    for (const [k, v] of Object.entries({
      ...d,
      name: d.attributes?.name ?? d.name,
      tags: (d.tags || d.segment_filter?.tags || []).join(", "),
      scheduled_at: time
        ? new Date(+time - time.getTimezoneOffset() * 60000)
            .toISOString()
            .slice(0, 16)
        : "",
    })) {
      const field = el("editor").elements.namedItem(k);
      if (field && v != null) field.value = v;
    }
  }
  async function load() {
    const [stats, rows] = await Promise.all([
      api("analytics"),
      api(tab + "?offset=" + offset),
    ]);
    active = stats.sending && stats.status === "active";
    el("sender").textContent =
      (active ? "Sẵn sàng gửi" : "Chưa bật gửi") +
      " · " +
      stats.sender +
      " · " +
      stats.daily_limit +
      " thư/ngày · " +
      stats.monthly_limit +
      " thư/tháng";
    el("metrics").innerHTML = Object.entries({
      sent: "Đã gửi",
      delivered: "Đã giao",
      opened: "Đã mở",
      clicked: "Đã nhấp",
      bounced: "Bị trả lại",
      unsubscribed: "Hủy đăng ký",
    })
      .map(
        ([k, v]) =>
          '<div class="col-6 col-md-4 col-lg-2"><div class="card card-body"><div class="text-secondary">' +
          v +
          '</div><strong class="h1 mb-0">' +
          Number(stats.counts[k] || 0) +
          "</strong></div></div>",
      )
      .join("");
    el("notice").classList.remove("text-danger");
    el("notice").textContent = stats.jobs
      .map((x) => x.status + " · " + x.n)
      .join("    ");
    el("tabs").replaceChildren();
    for (const [k, v] of Object.entries(labels))
      button(
        el("tabs"),
        v,
        () => {
          tab = k;
          offset = 0;
          return load();
        },
        "nav-link " + (tab === k ? "active" : ""),
      );
    el("heading").textContent = labels[tab];
    el("add").disabled = false;
    el("add").textContent =
      "+ " +
      {
        contacts: "Thêm người nhận",
        templates: "Tạo mẫu",
        campaigns: "Tạo chiến dịch",
      }[tab];
    const list = el("rows");
    list.textContent = rows.length ? "" : "Chưa có dữ liệu ở trang này.";
    for (const row of rows) {
      const { id, data: d, status } = row,
        path = tab + "/" + id,
        a = document.createElement("article");
      a.className =
        "d-flex flex-wrap align-items-center gap-2 border-bottom py-3";
      a.innerHTML =
        '<div class="flex-fill"><strong></strong><div class="text-secondary small"></div></div>';
      a.querySelector("strong").textContent = d.email || d.name;
      a.querySelector(".small").textContent = [
        {
          draft: "Bản nháp",
          subscribed: "Đã đăng ký",
          queued: "Đã xếp hàng",
          unsubscribed: "Đã hủy",
        }[status] || status,
        d.subject_template,
        d.attributes?.name,
        (d.tags || d.segment_filter?.tags)?.join(", "),
        d.scheduled_at && new Date(d.scheduled_at).toLocaleString("vi"),
      ]
        .filter(Boolean)
        .join(" · ");
      list.append(a);
      if (tab === "templates") {
        button(a, "Xem trước", async () => {
          const p = await api(path + "/preview", {
            variables: { name: "Minh" },
          });
          modal(
            p.subject,
            '<iframe title="Nội dung" sandbox class="w-100 border-0" height="350"></iframe>',
          );
          el("fields").firstChild.srcdoc =
            '<meta http-equiv="Content-Security-Policy" content="default-src &apos;none&apos;; style-src &apos;unsafe-inline&apos;">' +
            p.html;
        });
        if (active)
          button(a, "Gửi thử", () =>
            modal(
              "Gửi thử cho người đã đăng ký",
              input("to", "Email", "email"),
              async (f) => {
                await api("emails/send", { to: f.to, template_id: id });
                return "Đã xếp hàng một thư thử.";
              },
              "Gửi một thư",
            ),
          );
      }
      if (tab === "campaigns" && status === "draft" && active)
        button(
          a,
          "Phát hành",
          async () => {
            if (
              confirm(
                "Phát hành " +
                  d.name +
                  " cho " +
                  (d.segment_filter?.tags?.length
                    ? "nhóm " + d.segment_filter.tags.join(", ")
                    : "TẤT CẢ người đã đăng ký") +
                  "? Thao tác này không thể hoàn tác.",
              )
            ) {
              const r = await api(path + "/launch", {});
              await load();
              el("notice").textContent = "Đã xếp hàng " + r.count + " thư.";
            }
          },
          "btn btn-primary btn-sm",
        );
      if (["draft", "subscribed"].includes(status)) {
        button(a, "Sửa", () => edit(row));
        button(a, "Xóa", async () => {
          if (confirm("Xóa " + (d.email || d.name) + "?")) {
            await api(path, undefined, "DELETE");
            await load();
          }
        });
      }
    }
    el("pager").replaceChildren();
    if (offset)
      button(el("pager"), "← Trước", () => {
        offset -= 100;
        return load();
      });
    if (rows.length === 100)
      button(el("pager"), "Tiếp →", () => {
        offset += 100;
        return load();
      });
  }
  el("refresh").onclick = () => run(load);
  el("add").onclick = () => run(() => edit());
  await run(load);
})();
