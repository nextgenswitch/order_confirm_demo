const FINAL_STATUSES = new Set(["confirmed", "cancelled", "transferred"]);

function json(data, status = 200) {
  return Response.json(data, {
    status,
    headers: { "Access-Control-Allow-Origin": "*" },
  });
}

function xml(body) {
  return new Response(body, {
    headers: {
      "Content-Type": "text/xml; charset=UTF-8",
      "Access-Control-Allow-Origin": "*",
    },
  });
}

function sanitize(value) {
  return String(value ?? "").trim().slice(0, 500);
}

function normalizePhone(value) {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (/^8801\d{9}$/.test(digits)) return digits;
  if (/^01\d{9}$/.test(digits)) return `88${digits}`;
  if (/^1\d{9}$/.test(digits)) return `880${digits}`;
  return digits;
}

function config(env, request) {
  const origin = new URL(request.url).origin;
  return {
    ngsUrl: (env.NGS_URL || "").replace(/\/$/, ""),
    ngsAuth: env.NGS_AUTH || "",
    ngsSecret: env.NGS_SECRET || "",
    ngsFrom: env.NGS_FROM || "",
    baseUrl: (env.BASE_URL || origin).replace(/\/$/, ""),
    supportNumber: env.SUPPORT_NUMBER || "",
    audio: {
      orderPlaced: env.AUDIO_ORDER_PLACED || "",
      confirmed: env.AUDIO_CONFIRMED || "",
      cancelled: env.AUDIO_CANCELLED || "",
      transferred: env.AUDIO_TRANSFERRED || "",
      invalid: env.AUDIO_INVALID || "",
    },
  };
}

function buildVoiceXml(orderId, cfg) {
  const dtmfUrl = `${cfg.baseUrl}/api/voice/dtmf?orderId=${encodeURIComponent(orderId)}`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<response>",
    `  <gather action="${dtmfUrl}" method="POST" numDigits="1" timeout="15">`,
    `    <play>${cfg.audio.orderPlaced}</play>`,
    "  </gather>",
    "</response>",
  ].join("\n");
}

async function parseBody(request) {
  const type = request.headers.get("content-type") || "";
  if (type.includes("application/json")) return request.json();
  const form = await request.formData();
  return Object.fromEntries(form.entries());
}

async function getOrder(db, orderId) {
  const row = await db
    .prepare("SELECT * FROM orders WHERE order_id = ?")
    .bind(orderId)
    .first();
  if (!row) return null;
  return {
    orderId: row.order_id,
    placedAt: row.placed_at,
    updatedAt: row.updated_at,
    customer: JSON.parse(row.customer),
    products: JSON.parse(row.products),
    paymentMethod: row.payment_method,
    pricing: JSON.parse(row.pricing),
    status: row.status,
    callId: row.call_id,
    callStatus: row.call_status,
    demoTarget: row.demo_target,
    demoStartedAt: row.demo_started_at,
  };
}

async function updateOrder(db, orderId, fields) {
  const entries = Object.entries(fields);
  entries.push(["updated_at", new Date().toISOString()]);
  const assignments = entries.map(([key]) => `${key} = ?`).join(", ");
  await db
    .prepare(`UPDATE orders SET ${assignments} WHERE order_id = ?`)
    .bind(...entries.map(([, value]) => value), orderId)
    .run();
}

async function initiateCall(order, cfg) {
  if (!cfg.ngsUrl || !cfg.ngsAuth) return { demoMode: true, callId: null };
  const destination = normalizePhone(order.customer.phone);
  const body = new URLSearchParams({
    to: destination,
    from: cfg.ngsFrom,
    statusCallback: `${cfg.baseUrl}/api/voice/status?orderId=${encodeURIComponent(order.orderId)}`,
    responseXml: buildVoiceXml(order.orderId, cfg),
  });
  const response = await fetch(`${cfg.ngsUrl}/api/v1/call`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "X-Authorization": cfg.ngsAuth,
      "X-Authorization-Secret": cfg.ngsSecret,
    },
    body,
    signal: AbortSignal.timeout(10_000),
  });
  const responseText = await response.text();
  let data = {};
  try {
    data = JSON.parse(responseText);
  } catch {
    // Keep non-JSON API errors available in the diagnostic below.
  }
  if (!response.ok) {
    const detail = responseText.slice(0, 1000) || "empty response body";
    throw new Error(
      `NextGenSwitch returned HTTP ${response.status} for destination ending ${destination.slice(-4)} (${destination.length} digits): ${detail}`,
    );
  }
  return { demoMode: false, callId: data.call_id || null };
}

async function createOrder(request, env, cfg) {
  const body = await parseBody(request);
  if (!body.fullName || !body.phone || !body.address) {
    return json({ success: false, message: "Name, phone and address are required." }, 400);
  }

  const orderId = `ORD-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();
  const order = {
    orderId,
    placedAt: now,
    updatedAt: now,
    customer: {
      fullName: sanitize(body.fullName),
      phone: sanitize(body.phone),
      address: sanitize(body.address),
      note: sanitize(body.note),
    },
    products: Array.isArray(body.products) ? body.products : [],
    paymentMethod: sanitize(body.paymentMethod || "COD"),
    pricing: {
      subtotal: body.subtotal,
      deliveryFee: body.deliveryFee,
      discount: body.discount,
      total: Number(body.total) || Number(body.subtotal) || 0,
    },
    status: "awaiting_call",
  };

  await env.DB.prepare(
    `INSERT INTO orders
      (order_id, placed_at, updated_at, customer, products, payment_method, pricing, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      orderId,
      now,
      now,
      JSON.stringify(order.customer),
      JSON.stringify(order.products),
      order.paymentMethod,
      JSON.stringify(order.pricing),
      order.status,
    )
    .run();

  let call = { demoMode: true, callId: null };
  let callFailed = false;
  try {
    call = await initiateCall(order, cfg);
  } catch (error) {
    callFailed = true;
    console.error("NextGenSwitch call failed", error);
  }
  await updateOrder(env.DB, orderId, {
    status: callFailed ? "failed" : "call_initiated",
    call_id: call.callId,
  });
  return json({ success: true, orderId, demoMode: call.demoMode }, 201);
}

async function orderStatus(env, orderId) {
  const order = await getOrder(env.DB, orderId);
  if (!order) return json({ success: false, message: "Order not found." }, 404);

  if (order.demoTarget && order.demoStartedAt && !FINAL_STATUSES.has(order.status)) {
    const elapsed = Date.now() - Date.parse(order.demoStartedAt);
    const status = elapsed >= 5000 ? order.demoTarget : elapsed >= 2500 ? "answered" : "ringing";
    if (status !== order.status) {
      await updateOrder(env.DB, orderId, { status });
      order.status = status;
      order.updatedAt = new Date().toISOString();
    }
  }

  return json({
    success: true,
    orderId: order.orderId,
    status: order.status,
    callId: order.callId,
    callStatus: order.callStatus,
    customer: order.customer.fullName,
    phone: order.customer.phone,
    total: order.pricing.total,
    placedAt: order.placedAt,
    updatedAt: order.updatedAt,
  });
}

async function dtmfWebhook(request, env, cfg, orderId) {
  const body = await parseBody(request);
  const digits = String(body.Digits || body.digits || "").trim();
  const order = await getOrder(env.DB, orderId);
  if (!order) {
    return xml('<?xml version="1.0" encoding="UTF-8"?><response><say>Order not found. Goodbye.</say><hangup/></response>');
  }

  let status;
  let content;
  if (digits === "1") {
    status = "confirmed";
    content = `<play>${cfg.audio.confirmed}</play>`;
  } else if (digits === "2") {
    status = "cancelled";
    content = `<play>${cfg.audio.cancelled}</play>`;
  } else if (digits === "0") {
    status = "transferred";
    content = `<play>${cfg.audio.transferred}</play><dial>${cfg.supportNumber}</dial>`;
  } else {
    const url = `${cfg.baseUrl}/api/voice/dtmf?orderId=${encodeURIComponent(orderId)}`;
    content = `<gather action="${url}" method="POST" numDigits="1" timeout="15"><play>${cfg.audio.invalid}</play></gather>`;
  }
  if (status) await updateOrder(env.DB, orderId, { status });
  return xml(`<?xml version="1.0" encoding="UTF-8"?><response>${content}</response>`);
}

async function statusWebhook(request, env, orderId) {
  const body = await parseBody(request);
  const raw = String(body.status || body.CallStatus || body.call_status || "").toLowerCase();
  const order = await getOrder(env.DB, orderId);
  if (order) {
    const fields = { call_status: raw };
    if (!FINAL_STATUSES.has(order.status)) {
      if (raw === "ringing") fields.status = "ringing";
      else if (["established", "answered", "active"].includes(raw)) fields.status = "answered";
      else if (["no-answer", "no_answer", "busy", "disconnected"].includes(raw)) fields.status = "no_answer";
      else if (raw === "failed") fields.status = "failed";
    }
    await updateOrder(env.DB, orderId, fields);
  }
  return new Response("OK");
}

async function simulate(request, env) {
  const { orderId, digit } = await parseBody(request);
  const order = await getOrder(env.DB, orderId);
  if (!order) return json({ success: false, message: "Order not found." }, 404);
  const targets = { 1: "confirmed", 2: "cancelled", 0: "transferred" };
  const target = targets[digit];
  if (!target) return json({ success: false, message: "Invalid digit." }, 400);
  await updateOrder(env.DB, orderId, {
    status: "ringing",
    demo_target: target,
    demo_started_at: new Date().toISOString(),
  });
  return json({ success: true });
}

async function retry(env, cfg, orderId) {
  const order = await getOrder(env.DB, orderId);
  if (!order) return json({ success: false, message: "Order not found." }, 404);
  if (FINAL_STATUSES.has(order.status)) {
    return json({ success: false, message: "Order is already finalised." }, 400);
  }
  let call = { demoMode: true, callId: null };
  let callFailed = false;
  try {
    call = await initiateCall(order, cfg);
  } catch (error) {
    callFailed = true;
    console.error("NextGenSwitch retry failed", error);
  }
  await updateOrder(env.DB, orderId, {
    status: callFailed ? "failed" : "call_initiated",
    call_id: call.callId,
    demo_target: null,
    demo_started_at: null,
  });
  return json({ success: true, demoMode: call.demoMode });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Headers": "Content-Type",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        },
      });
    }

    const url = new URL(request.url);
    const cfg = config(env, request);
    try {
      if (request.method === "POST" && url.pathname === "/api/orders") return createOrder(request, env, cfg);
      if (request.method === "POST" && url.pathname === "/api/demo/simulate") return simulate(request, env);
      if (request.method === "POST" && url.pathname === "/api/voice/dtmf") return dtmfWebhook(request, env, cfg, url.searchParams.get("orderId"));
      if (request.method === "POST" && url.pathname === "/api/voice/status") return statusWebhook(request, env, url.searchParams.get("orderId"));

      const statusMatch = url.pathname.match(/^\/api\/orders\/([^/]+)\/status$/);
      if (request.method === "GET" && statusMatch) return orderStatus(env, decodeURIComponent(statusMatch[1]));
      const retryMatch = url.pathname.match(/^\/api\/orders\/([^/]+)\/retry$/);
      if (request.method === "POST" && retryMatch) return retry(env, cfg, decodeURIComponent(retryMatch[1]));
      if (url.pathname.startsWith("/api/")) return json({ success: false, message: "Not found." }, 404);

      return env.ASSETS.fetch(request);
    } catch (error) {
      console.error(error);
      return json({ success: false, message: "Internal server error." }, 500);
    }
  },
};
