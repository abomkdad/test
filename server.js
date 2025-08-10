/**
 * Miami WhatsApp MVP – Server & UI
 * - WhatsApp Cloud API webhook + sender
 * - Taskey AddLead/AddPurchase integration
 * - Minimal in-memory + sqlite message log
 */

require('dotenv').config();
const express = require('express');
const bodyParser = require('body-parser');
const axios = require('axios').default;
const path = require('path');
const cors = require('cors');
const sqlite3 = require('sqlite3').verbose();

const app = express();
app.use(cors());
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));

const PORT = process.env.PORT || 3000;

// ---- ENV VARS ----
const WA_VERIFY_TOKEN = process.env.WA_VERIFY_TOKEN || 'miami-verify';
const WA_ACCESS_TOKEN = process.env.WA_ACCESS_TOKEN;
const WA_PHONE_NUMBER_ID = process.env.WA_PHONE_NUMBER_ID;
const TASKEY_TOKEN = process.env.TASKEY_TOKEN || '';
const TASKEY_ADD_LEAD_URL = process.env.TASKEY_ADD_LEAD_URL || '';
const TASKEY_ADD_PURCHASE_URL = process.env.TASKEY_ADD_PURCHASE_URL || '';
const TASKEY_ADD_TASK_URL = process.env.TASKEY_ADD_TASK_URL || '';
const SOURCE_TAG = process.env.SOURCE_TAG || 'miami-landing';
const APP_NAME = process.env.APP_NAME || 'Miami';

// ---- DB (sqlite) ----
const db = new sqlite3.Database(':memory:');
db.serialize(() => {
  db.run(`CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    phone TEXT,
    direction TEXT,  -- 'in' | 'out'
    body TEXT,
    ts INTEGER
  )`);
});

// ---- Helpers ----
function saveMessage(phone, direction, body) {
  return new Promise((resolve, reject) => {
    db.run(
      `INSERT INTO messages (phone, direction, body, ts) VALUES (?,?,?,?)`,
      [phone, direction, body, Date.now()],
      function (err) {
        if (err) return reject(err);
        resolve(this.lastID);
      }
    );
  });
}

function taskeyHeaders() {
  // Some Taskey endpoints accept 'token', others 'api_key'.
  // We'll send both, server will use the right one.
  return {
    'Content-Type': 'application/x-www-form-urlencoded'
  };
}

const qs = (obj) => new URLSearchParams(obj).toString();

async function createTaskeyLead({ name = '', phone, comment = '', source = SOURCE_TAG, channel = 'WhatsApp' }) {
  if (!TASKEY_ADD_LEAD_URL || !TASKEY_TOKEN) return { skipped: true };
  const data = {
    token: TASKEY_TOKEN, api_key: TASKEY_TOKEN,
    name, phone, comment, source, channel
  };
  try {
    const res = await axios.post(TASKEY_ADD_LEAD_URL, qs(data), { headers: taskeyHeaders() });
    return { ok: true, data: res.data };
  } catch (e) {
    return { ok: false, error: e?.response?.data || e.message };
  }
}

async function createTaskeyPurchase({ productname, amount, name = '', phone, mail = '' }) {
  if (!TASKEY_ADD_PURCHASE_URL || !TASKEY_TOKEN) return { skipped: true };
  const data = {
    token: TASKEY_TOKEN, api_key: TASKEY_TOKEN,
    productname, amount, name, phone, mail
  };
  try {
    const res = await axios.post(TASKEY_ADD_PURCHASE_URL, qs(data), { headers: taskeyHeaders() });
    return { ok: true, data: res.data };
  } catch (e) {
    return { ok: false, error: e?.response?.data || e.message };
  }
}

async function whSendText({ to, text }) {
  if (!WA_ACCESS_TOKEN || !WA_PHONE_NUMBER_ID) throw new Error('Missing WA env');
  const url = `https://graph.facebook.com/v20.0/${WA_PHONE_NUMBER_ID}/messages`;
  const payload = {
    messaging_product: "whatsapp",
    to,
    type: "text",
    text: { body: text }
  };
  const res = await axios.post(url, payload, {
    headers: {
      Authorization: `Bearer ${WA_ACCESS_TOKEN}`,
      'Content-Type': 'application/json'
    }
  });
  return res.data;
}

// ---- Routes ----
app.get('/health', (req, res) => {
  res.json({ ok: true, app: APP_NAME, time: new Date().toISOString() });
});

// Agent UI
app.use('/', express.static(path.join(__dirname, 'public')));

// Simple messages fetch
app.get('/api/messages', (req, res) => {
  const phone = (req.query.phone || '').replace(/[^\d]/g, '');
  db.all(
    `SELECT * FROM messages WHERE phone=? ORDER BY ts ASC`,
    [phone],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ messages: rows || [] });
    }
  );
});

// Send message
app.post('/api/send', async (req, res) => {
  try {
    const to = (req.body.to || '').replace(/[^\d]/g, '');
    const text = String(req.body.text || '').trim();
    if (!to || !text) return res.status(400).json({ error: 'to & text are required' });
    const r = await whSendText({ to, text });
    await saveMessage(to, 'out', text);
    res.json({ ok: true, result: r });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// WhatsApp webhook verification
app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === WA_VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

// WhatsApp webhook receiver
app.post('/webhook', async (req, res) => {
  try {
    const body = req.body;
    // Basic guard
    if (body.object !== 'whatsapp_business_account') {
      return res.sendStatus(200);
    }
    const entries = body.entry || [];
    for (const entry of entries) {
      const changes = entry.changes || [];
      for (const change of changes) {
        const value = change.value || {};
        const messages = value.messages || [];
        const contacts = value.contacts || [];
        if (!messages.length) continue;
        const msg = messages[0];
        const from = msg.from; // phone number in E.164 without '+'
        let text = '';
        if (msg.type === 'text') text = msg.text.body;
        else if (msg.type === 'button') text = msg.button?.text || 'Button';
        else text = `[${msg.type}]`;
        await saveMessage(from, 'in', text);

        // Create/append lead in Taskey
        const contact = contacts[0] || {};
        const name = contact.profile?.name || '';
        await createTaskeyLead({ name, phone: from, comment: text });

        // Optional auto-reply
        // await whSendText({ to: from, text: `تم استلام رسالتك – ${APP_NAME}.` });
      }
    }
    res.sendStatus(200);
  } catch (e) {
    console.error('webhook error:', e.message);
    res.sendStatus(200);
  }
});

// Meshulam webhook (optional)
app.post('/meshulam-webhook', async (req, res) => {
  try {
    const payload = req.body || {};
    // Expect fields like: phone, amount, productname
    const phone = (payload.phone || '').replace(/[^\d]/g, '');
    const amount = String(payload.amount || '');
    const productname = payload.productname || 'Purchase';
    const r = await createTaskeyPurchase({ productname, amount, phone });
    res.json({ ok: true, taskey: r });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Fallback 404
app.use((req, res) => res.status(404).json({ error: 'Not found' }));

app.listen(PORT, () => {
  console.log(`Miami MVP server running on :${PORT}`);
});