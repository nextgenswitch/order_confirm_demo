# Order Confirmation via Voice Call

## Deploy to Cloudflare Workers

This project is configured for Cloudflare Workers, static assets, and D1. Run
the following commands from the project directory in a shell where
`CLOUDFLARE_API_TOKEN` is set.

### 1. Install dependencies

```bash
npm install
```

### 2. Create the D1 database

```bash
npx wrangler d1 create order-confirmation-db --location apac --binding DB --update-config
```

This command writes the database ID into `wrangler.jsonc`. If the database
already exists, get its ID with `npx wrangler d1 list` and replace
`REPLACE_WITH_D1_DATABASE_ID` in `wrangler.jsonc` manually.

### 3. Apply the production database migration

```bash
npx wrangler d1 migrations apply order-confirmation-db --remote
```

Confirm the migration when Wrangler prompts.

### 4. Configure non-secret values

Edit the `vars` section in `wrangler.jsonc` and set `NGS_URL`, `NGS_FROM`,
`SUPPORT_NUMBER`, and the audio URLs. `BASE_URL` is optional: when omitted, the
Worker automatically uses its public request origin for webhook URLs.

### 5. Store API credentials as Worker secrets

```bash
npx wrangler secret put NGS_AUTH
npx wrangler secret put NGS_SECRET
```

Enter each value when prompted. Do not put these credentials in
`wrangler.jsonc` or commit them to Git.

### 6. Deploy

```bash
npm run deploy
```

Wrangler prints a URL similar to:

```text
https://order-confirmation.<your-subdomain>.workers.dev
```

That HTTPS URL serves the frontend and accepts the NextGenSwitch webhook
callbacks. To verify the deployment:

```bash
curl -I https://order-confirmation.<your-subdomain>.workers.dev
```

> This server has an older glibc version than the local Cloudflare runtime
> requires, so `wrangler dev` and local D1 emulation may fail here. Remote
> migration and `wrangler deploy` are unaffected.

A production-ready demo that shows how to integrate **NextGenSwitch Programmable Voice API** into an e-commerce checkout flow. When a customer places an order, the system automatically calls their phone number. The customer confirms or cancels the order by pressing a key — no agent required.

---

## How It Works

```
Customer places order
        ↓
Backend calls customer's phone (NextGenSwitch API)
        ↓
Customer hears an IVR prompt
  Press 1 → Order CONFIRMED
  Press 2 → Order CANCELLED
  Press 0 → Transfer to Support agent
        ↓
Frontend polls for result and shows outcome in real-time
```

The UI has three views:

1. **Checkout** — product list, delivery form, payment method, coupon
2. **Call in Progress** — animated ringing phone, live call status, DTMF option cards
3. **Result** — confirmed / cancelled / transferred / no-answer overlay

---

## Requirements

- **Node.js v18+** (uses native `fetch`; no extra HTTP library needed)
- A **NextGenSwitch** account with API credentials → [nextgenswitch.com](https://nextgenswitch.com)
- A **publicly reachable URL** for webhooks (use [ngrok](https://ngrok.com) during local development)

---

## Quick Start

### 1. Clone / copy the project

```bash
git clone <repo-url> order-confirmation
cd order-confirmation
```

### 2. Install dependencies

```bash
npm install
```

### 3. Configure environment

Copy the example file and fill in your credentials:

```bash
cp .env.example .env
```

Open `.env` and set the required values (see [Environment Variables](#environment-variables) below).

### 4. Expose your local server (development only)

NextGenSwitch needs to send webhook events back to your server. Use ngrok to get a public URL:

```bash
ngrok http 3000
```

Copy the HTTPS URL (e.g. `https://abc123.ngrok-free.app`) and set it as `BASE_URL` in `.env`.

### 5. Start the server

```bash
# Production
npm start

# Development (auto-restarts on file changes)
npm run dev
```

Open `http://localhost:3000` in your browser.

---

## Environment Variables

All configuration is done via the `.env` file. Copy `.env.example` as a starting point.

| Variable             | Required | Description                                                                     |
| -------------------- | -------- | ------------------------------------------------------------------------------- |
| `NGS_URL`            | ✅       | NextGenSwitch base URL, e.g. `https://example.nextgenswitch.com`                |
| `NGS_AUTH`           | ✅       | Your `X-Authorization` API key                                                  |
| `NGS_SECRET`         | ✅       | Your `X-Authorization-Secret` key                                               |
| `NGS_FROM`           | ✅       | Caller ID / DID number registered in your NGS account                           |
| `BASE_URL`           | ✅       | Public URL of this server (used for webhook callbacks). Use ngrok for local dev |
| `SUPPORT_NUMBER`     | ⚠️       | Extension or number to transfer to when customer presses 0                      |
| `PORT`               | —        | HTTP port (default: `3000`)                                                     |
| `AUDIO_ORDER_PLACED` | —        | MP3/WAV URL played as the main IVR prompt.                                      |
| `AUDIO_CONFIRMED`    | —        | Audio played after customer presses 1                                           |
| `AUDIO_CANCELLED`    | —        | Audio played after customer presses 2                                           |
| `AUDIO_TRANSFERRED`  | —        | Audio played before transferring to support                                     |
| `AUDIO_INVALID`      | —        | Audio played when customer presses an unrecognised key                          |
| `AUDIO_NO_INPUT`     | —        | Audio played when customer does not press any key (timeout)                     |

### Demo Mode

If `NGS_URL` or `NGS_AUTH` is left blank, the app runs in **Demo Mode**. No real calls are made. Simulation buttons appear on the call-in-progress screen so you can test the full UI flow without real credentials.

---

## Project Structure

```
order-confirmation/
├── index.js          # Express backend — API routes, NGS integration
├── package.json
├── .env              # Your local config (not committed)
├── .env.example      # Template with all supported variables
└── public/
    └── index.html    # Single-page frontend (Tailwind CSS, vanilla JS)
```

---

## API Reference

### `POST /api/orders`

Create a new order and trigger an outbound call.

**Request body (JSON):**

```json
{
  "fullName": "Rahim Uddin",
  "phone": "01712345678",
  "address": "Dhaka, Bangladesh",
  "note": "Leave at door",
  "products": [...],
  "paymentMethod": "COD",
  "subtotal": 2597,
  "deliveryFee": 60,
  "discount": 531,
  "total": 2126
}
```

**Response:**

```json
{ "success": true, "orderId": "ORD-1234567890", "demoMode": false }
```

---

### `GET /api/orders/:orderId/status`

Poll the current status of an order. The frontend calls this every 2 seconds.

**Response:**

```json
{
  "success": true,
  "orderId": "ORD-1234567890",
  "status": "confirmed",
  "customer": "Rahim Uddin",
  "phone": "01712345678",
  "total": 2126
}
```

**Possible status values:**

| Status           | Meaning                                        |
| ---------------- | ---------------------------------------------- |
| `awaiting_call`  | Order saved, call not yet initiated            |
| `call_initiated` | API request sent to NextGenSwitch              |
| `ringing`        | Phone is ringing                               |
| `answered`       | Customer picked up                             |
| `confirmed`      | Customer pressed **1**                         |
| `cancelled`      | Customer pressed **2**                         |
| `transferred`    | Customer pressed **0**, transferred to support |
| `no_answer`      | Customer did not answer / busy                 |
| `failed`         | Call failed at carrier level                   |

---

### `POST /api/voice/dtmf` _(NGS webhook)_

Called by NextGenSwitch when the customer presses a key. Returns Voice XML.

Query param: `?orderId=ORD-xxx`

**NGS posts:** `Digits=1` (or `2` or `0`)

**Returns:** Voice XML response, e.g.:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<response>
  <play>https://example.com/order_confirmed.mp3</play>
</response>
```

---

### `POST /api/voice/status` _(NGS webhook)_

Called by NextGenSwitch to report call state changes (ringing, answered, disconnected, etc.).

---

### `POST /api/demo/simulate` _(demo only)_

Simulates a customer key press without a real call. Only active in Demo Mode.

**Request body:** `{ "orderId": "ORD-xxx", "digit": "1" }`

---

### `POST /api/orders/:orderId/retry`

Re-initiates the call for orders in `no_answer` state.

---

## Integrating Into Your Own Project

To add voice-based order confirmation to an existing Node.js app, you need three things:

### 1. Trigger the call after order creation

```javascript
// After saving the order to your database, call NGS:
const body = new URLSearchParams({
  to: customerPhone, // customer's phone number
  from: process.env.NGS_FROM, // your DID / caller ID
  statusCallback: `${process.env.BASE_URL}/api/voice/status?orderId=${orderId}`,
  responseXml: buildVoiceXml(orderId),
});

await fetch(`${process.env.NGS_URL}/api/v1/call`, {
  method: "POST",
  headers: {
    "Content-Type": "application/x-www-form-urlencoded",
    "X-Authorization": process.env.NGS_AUTH,
    "X-Authorization-Secret": process.env.NGS_SECRET,
  },
  body: body.toString(),
});
```

### 2. Build the Voice XML

```javascript
function buildVoiceXml(orderId) {
  const dtmfUrl = `${process.env.BASE_URL}/api/voice/dtmf?orderId=${orderId}`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<response>
  <gather action="${dtmfUrl}" method="POST" numDigits="1" timeout="15">
    <play>https://example.com/order_prompt.mp3</play>
  </gather>
</response>`;
}
```

### 3. Handle the DTMF webhook

```javascript
app.post("/api/voice/dtmf", (req, res) => {
  const orderId = req.query.orderId;
  const digit = req.body.Digits || req.body.digits;

  if (digit === "1") {
    // update order status to confirmed in your DB
    return res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<response><play>https://example.com/confirmed.mp3</play></response>`);
  }

  if (digit === "2") {
    // update order status to cancelled in your DB
    return res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<response><play>https://example.com/cancelled.mp3</play></response>`);
  }
});
```

> **Important:** Your server must be reachable from the internet for webhooks to work. In production, deploy to a public host. For local development, use `ngrok http 3000` and set `BASE_URL` to the ngrok HTTPS URL.

---

## Voice XML Tags Reference

All tags are lowercase as required by NextGenSwitch.

| Tag                                                | Purpose                                     |
| -------------------------------------------------- | ------------------------------------------- |
| `<response>`                                       | Root wrapper for all Voice XML              |
| `<gather action="..." numDigits="1" timeout="15">` | Collect DTMF key press from caller          |
| `<play>https://example.com/audio.mp3</play>`       | Play a pre-recorded audio file              |
| `<dial>1002</dial>`                                | Transfer the call to an extension or number |
| `<hangup/>`                                        | End the call                                |

---

## Troubleshooting

**Server starts but shows "DEMO MODE"**
→ Check that `NGS_URL` and `NGS_AUTH` are set in `.env` and that the `.env` file is in the project root.

**NGS calls are made but DTMF webhook never fires**
→ `BASE_URL` is not set or is not publicly reachable. Make sure you are using the ngrok HTTPS URL, not `localhost`.

**Call goes through but order status stays `call_initiated`**
→ The status callback URL is unreachable. Same fix as above — set a correct `BASE_URL`.

**Audio does not play during the call**
→ The `AUDIO_*` URLs must be publicly accessible MP3 or WAV files. All `AUDIO_*` variables must be set to valid URLs.

**`PathError: Missing parameter name` on startup**
→ You are using Express 5. Do not use `app.get('*', ...)` for SPA fallback; use `app.use(...)` instead. This project already handles this correctly.

---

## License

ISC
