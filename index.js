"use strict";

require("dotenv").config();

const express = require("express");
const cors = require("cors");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

// Config (set via environment variables)
const NGS_URL = (process.env.NGS_URL || "").replace(/\/$/, "");
const NGS_AUTH = process.env.NGS_AUTH || "";
const NGS_SECRET = process.env.NGS_SECRET || "";
const NGS_FROM = process.env.NGS_FROM || "";
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(
  /\/$/,
  "",
);
const SUPPORT_NUM = process.env.SUPPORT_NUMBER || "";
const DEMO_MODE = !(NGS_URL && NGS_AUTH);

// Audio URLs for <play> — falls back to <Say> if not set
const AUDIO = {
  orderPlaced: process.env.AUDIO_ORDER_PLACED || "",
  noInput: process.env.AUDIO_NO_INPUT || "",
  confirmed: process.env.AUDIO_CONFIRMED || "",
  cancelled: process.env.AUDIO_CANCELLED || "",
  transferred: process.env.AUDIO_TRANSFERRED || "",
  invalid: process.env.AUDIO_INVALID || "",
};

// Returns <play> when an audio URL is configured, otherwise <Say>
const voice = (text, url) =>
  url ? `<play>${url}</play>` : `<say>${text}</say>`;

// In-memory order store
// status: awaiting_call | call_initiated | ringing | answered |
//         confirmed | cancelled | transferred | no_answer | failed
const orders = new Map();

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, "public")));

const sanitize = (s) =>
  String(s ?? "")
    .trim()
    .slice(0, 500);

function stamp(order, status) {
  order.status = status;
  order.updatedAt = new Date().toISOString();
}

function buildVoiceXml(orderId, name, totalAmt) {
  const dtmfUrl = `${BASE_URL}/api/voice/dtmf?orderId=${encodeURIComponent(orderId)}`;
  var xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<response>",
    `  <gather action="${dtmfUrl}" method="POST" numDigits="1" timeout="15">`,
    `  <play>${AUDIO.orderPlaced}</play>`,
    `  </gather>`,
    // `  <hangup/>`,
    `</response>`,
  ].join("\n");

  //   print response xml
  //   console.log("[VoiceXML]", xml);
  return xml;
}

async function initiateCall(order) {
  if (DEMO_MODE) {
    console.warn("[DEMO] NGS not configured");
    return;
  }
  const body = new URLSearchParams({
    to: order.customer.phone,
    from: NGS_FROM,
    statusCallback: `${BASE_URL}/api/voice/status?orderId=${encodeURIComponent(order.orderId)}`,
    responseXml: buildVoiceXml(
      order.orderId,
      order.customer.fullName,
      order.pricing.total,
    ),
  });
  const ngsRes = await fetch(`${NGS_URL}/api/v1/call`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "X-Authorization": NGS_AUTH,
      "X-Authorization-Secret": NGS_SECRET,
    },
    body: body.toString(),
    signal: AbortSignal.timeout(10_000),
  });
  const ngsData = await ngsRes.json().catch(() => ({}));
  console.log("[NGS]", ngsRes.status, JSON.stringify(ngsData));
  if (ngsData.call_id) order.callId = ngsData.call_id;
}

// POST /api/orders
app.post("/api/orders", async (req, res) => {
  const {
    fullName,
    phone,
    address,
    note,
    products,
    paymentMethod,
    subtotal,
    deliveryFee,
    discount,
    total,
  } = req.body;
  if (!fullName || !phone || !address)
    return res.status(400).json({
      success: false,
      message: "Name, phone and address are required.",
    });

  const orderId = "ORD-" + Date.now();
  const totalAmt = Number(total) || Number(subtotal) || 0;
  const order = {
    orderId,
    placedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    customer: {
      fullName: sanitize(fullName),
      phone: sanitize(phone),
      address: sanitize(address),
      note: sanitize(note),
    },
    products: Array.isArray(products) ? products : [],
    paymentMethod: sanitize(paymentMethod || "COD"),
    pricing: { subtotal, deliveryFee, discount, total: totalAmt },
    status: "awaiting_call",
    callId: null,
    callStatus: null,
  };
  orders.set(orderId, order);
  console.log(
    "[Order]",
    orderId,
    order.customer.fullName,
    order.customer.phone,
  );

  try {
    await initiateCall(order);
  } catch (err) {
    console.error("[NGS Error]", err.message);
  }
  stamp(order, "call_initiated");
  return res.status(201).json({ success: true, orderId, demoMode: DEMO_MODE });
});

// GET /api/orders/:orderId/status
app.get("/api/orders/:orderId/status", (req, res) => {
  const order = orders.get(req.params.orderId);
  if (!order)
    return res
      .status(404)
      .json({ success: false, message: "Order not found." });
  res.json({
    success: true,
    orderId: order.orderId,
    status: order.status,
    callId: order.callId,
    callStatus: order.callStatus,
    customer: order.customer.fullName,
    phone: order.customer.phone,
    total: order.pricing?.total,
    placedAt: order.placedAt,
    updatedAt: order.updatedAt,
  });
});

// POST /api/voice/dtmf  — NextGenSwitch DTMF webhook
app.post("/api/voice/dtmf", (req, res) => {
  const orderId = req.query.orderId;
  const digits = String(req.body.Digits || req.body.digits || "").trim();
  const order = orders.get(orderId);
  console.log("[DTMF]", orderId, "→", digits);

  if (!order)
    return res
      .type("text/xml")
      .send(
        '<?xml version="1.0" encoding="UTF-8"?><response><say>Order not found. Goodbye.</say><hangup/></response>',
      );

  let xml;
  if (digits === "1") {
    console.log("[Customer confirmed the order]");
    stamp(order, "confirmed");
    xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      "<response>",
      `  <play>${AUDIO.confirmed}</play>`,
      //   `  <hangup/>`,
      `</response>`,
    ].join("\n");
  } else if (digits === "2") {
    console.log("[Customer cancelled the order]");
    stamp(order, "cancelled");
    xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      "<response>",
      `  <play>${AUDIO.cancelled}</play>`,
      //   `  <hangup/>`,
      `</response>`,
    ].join("\n");
  } else if (digits === "0") {
    stamp(order, "transferred");
    xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      "<response>",
      `  <play>${AUDIO.transferred}</play>`,
      `  <dial>${SUPPORT_NUM}</dial>`,
      //   `  <hangup/>`,
      `</response>`,
    ].join("\n");
  } else {
    console.log("[Customer pressed an invalid key]");
    const dtmfUrl = `${BASE_URL}/api/voice/dtmf?orderId=${encodeURIComponent(orderId)}`;
    xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      "<response>",
      `  <gather action="${dtmfUrl}" method="POST" numDigits="1" timeout="15">`,
      `  <play>${AUDIO.invalid}</play>`,
      `  </gather>`,
      //   `  <hangup/>`,
      `</response>`,
    ].join("\n");

    order.updatedAt = new Date().toISOString();
  }

  console.log("[VoiceXML]", xml);

  res.type("text/xml").send(xml);
});

// POST /api/voice/status  — call-state webhook
app.post("/api/voice/status", (req, res) => {
  const orderId = req.query.orderId;
  const rawStatus = String(
    req.body.status || req.body.CallStatus || req.body.call_status || "",
  ).toLowerCase();
  const order = orders.get(orderId);
  console.log("[CallStatus]", orderId, "→", rawStatus);
  if (order) {
    order.callStatus = rawStatus;
    const terminal = ["confirmed", "cancelled", "transferred"];
    if (!terminal.includes(order.status)) {
      if (rawStatus === "ringing") stamp(order, "ringing");
      else if (["established", "answered", "active"].includes(rawStatus))
        stamp(order, "answered");
      else if (["no-answer", "no_answer", "busy"].includes(rawStatus))
        stamp(order, "no_answer");
      else if (rawStatus === "failed") stamp(order, "failed");
      else if (rawStatus === "disconnected") stamp(order, "no_answer");
    }
  }
  res.status(200).send("OK");
});

// POST /api/demo/simulate  — demo: simulate customer key press
app.post("/api/demo/simulate", (req, res) => {
  const { orderId, digit } = req.body;
  const order = orders.get(orderId);
  if (!order)
    return res
      .status(404)
      .json({ success: false, message: "Order not found." });
  const resultMap = { 1: "confirmed", 2: "cancelled", 0: "transferred" };
  if (!resultMap[digit])
    return res.status(400).json({ success: false, message: "Invalid digit." });
  stamp(order, "ringing");
  setTimeout(() => {
    stamp(order, "answered");
    setTimeout(() => stamp(order, resultMap[digit]), 2500);
  }, 2500);
  res.json({ success: true });
});

// POST /api/orders/:orderId/retry
app.post("/api/orders/:orderId/retry", async (req, res) => {
  const order = orders.get(req.params.orderId);
  if (!order)
    return res
      .status(404)
      .json({ success: false, message: "Order not found." });
  if (["confirmed", "cancelled", "transferred"].includes(order.status))
    return res
      .status(400)
      .json({ success: false, message: "Order is already finalised." });
  order.callId = null;
  stamp(order, "call_initiated");
  try {
    await initiateCall(order);
  } catch (err) {
    console.error("[NGS Retry Error]", err.message);
  }
  res.json({ success: true, demoMode: DEMO_MODE });
});

// SPA fallback
app.use((req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.listen(PORT, "0.0.0.0", () => {
  const { networkInterfaces } = require("os");
  const nets = networkInterfaces();
  const ips = Object.values(nets)
    .flat()
    .filter((n) => n.family === "IPv4" && !n.internal)
    .map((n) => n.address);

  console.log(`\n  ShopBD Demo  →  http://localhost:${PORT}`);
  ips.forEach((ip) => console.log(`               →  http://${ip}:${PORT}`));
  console.log(
    `  Mode         →  ${DEMO_MODE ? "DEMO  (set NGS_URL + NGS_AUTH to go live)" : "LIVE"}`,
  );
  if (!DEMO_MODE)
    console.log(
      `  NGS          →  ${NGS_URL}\n  Webhooks     →  ${BASE_URL}/api/voice/{dtmf,status}`,
    );
  console.log();
});
