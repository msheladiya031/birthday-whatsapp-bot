import fs from "node:fs";
import path from "node:path";
import express from "express";
import cors from "cors";
import QRCode from "qrcode";
import pino from "pino";
import nodemailer from "nodemailer";
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState
} from "baileys";

let sharpMod = null;
try {
  sharpMod = (await import("sharp")).default;
} catch {
  // Optional on local Windows if not installed; required on Render Docker
}

const PORT = Number(process.env.PORT || process.env.WA_BOT_PORT || 3001);
const DATA_DIR = process.env.DATA_DIR || ".";
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
const LEGACY_AUTH_DIR = `${DATA_DIR}/baileys_auth`;
const AUTH_DIR_CARD = `${DATA_DIR}/baileys_auth_card`;
const USERS_REGISTRY_PATH = `${DATA_DIR}/wa_users.json`;

// Preserve any existing single-session login as the Card WhatsApp session for main admin
if (fs.existsSync(LEGACY_AUTH_DIR) && !fs.existsSync(AUTH_DIR_CARD)) {
  try {
    fs.renameSync(LEGACY_AUTH_DIR, AUTH_DIR_CARD);
    console.log("[WA-BOT] Migrated existing WhatsApp session to admin Card WhatsApp.");
  } catch {
    // Ignore migration error
  }
}

function normalizeUserId(raw) {
  const clean = String(raw || "admin").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
  return clean || "admin";
}

function getEmailConfigPath(userId) {
  const uid = normalizeUserId(userId);
  return uid === "admin" ? `${DATA_DIR}/email_config.json` : `${DATA_DIR}/email_config_${uid}.json`;
}

function getAuthDir(userId, slot) {
  const uid = normalizeUserId(userId);
  const s = slot === "msg" ? "msg" : "card";
  return uid === "admin" ? `${DATA_DIR}/baileys_auth_${s}` : `${DATA_DIR}/baileys_auth_${uid}_${s}`;
}

function readEmailConfig(userId = "admin") {
  const uid = normalizeUserId(userId);
  const cfgPath = getEmailConfigPath(uid);
  try {
    if (fs.existsSync(cfgPath)) {
      const raw = JSON.parse(fs.readFileSync(cfgPath, "utf-8"));
      if (raw?.user && raw?.pass) {
        return {
          user: String(raw.user).trim(),
          pass: String(raw.pass).trim(),
          host: String(raw.host || "smtp.gmail.com").trim(),
          port: Number(raw.port || 465)
        };
      }
    }
  } catch {
    // Fallback to env for main admin
  }
  if (uid === "admin" && process.env.SMTP_USER && process.env.SMTP_PASS) {
    return {
      user: String(process.env.SMTP_USER).trim(),
      pass: String(process.env.SMTP_PASS).trim(),
      host: String(process.env.SMTP_HOST || "smtp.gmail.com").trim(),
      port: Number(process.env.SMTP_PORT || 465)
    };
  }
  return null;
}

const WA_LOGOUT_ALERT_EMAIL = process.env.WA_LOGOUT_ALERT_EMAIL || "studentoffices108@gmail.com";
const APPS_SCRIPT_MAILER_URL =
  process.env.APPS_SCRIPT_MAILER_URL ||
  "https://script.google.com/macros/s/AKfycbz5t_cgRF-y5ddBPCvZ0UMlt7G9A42fHjGcQjKJbB-Ks3GhWZcnA9zIIFr6AR6UcHp0/exec";
const APPS_SCRIPT_MAILER_SECRET = process.env.APPS_SCRIPT_MAILER_SECRET || "sardhardham_alert_2026";

function createTransporter(cfg) {
  return nodemailer.createTransport({
    host: cfg.host || "smtp.gmail.com",
    port: Number(cfg.port || 465),
    secure: Number(cfg.port || 465) === 465,
    auth: { user: cfg.user, pass: cfg.pass },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 45000
  });
}

async function sendWaLogoutAlertEmail(session, reason, prevNumber = "", cooldownMs = 15 * 60 * 1000, force = false) {
  const now = Date.now();
  if (!force && session?.lastLogoutAlertAt && now - session.lastLogoutAlertAt < cooldownMs) {
    return { ok: false, skipped: true, reason: "cooldown" };
  }
  const istTime = new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour12: true });
  const label = session?.label || "WhatsApp";
  const siteUrl = process.env.CLOUD_SITE_URL || "https://birthday-tracker.varnigraphic.workers.dev";
  const subject = `⚠️ WhatsApp Logged Out Alert (${label})`;
  const text = [
    `જય સ્વામિનારાયણ,`,
    ``,
    `તમારું WhatsApp (${label}) Logout થઈ ગયું છે!`,
    prevNumber ? `નંબર: +${prevNumber}` : null,
    `કારણ: ${reason}`,
    `સમય (IST): ${istTime}`,
    ``,
    `કૃપા કરીને નીચેની લિંક ખોલીને ફરીથી QR Code સ્કેન કરો જેથી Auto-Send બંધ ન થાય:`,
    siteUrl
  ].filter((l) => l !== null).join("\n");

  const html = `
    <div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;padding:20px;border:1px solid #fecaca;border-radius:12px;background:#fff7f7;">
      <h2 style="color:#b91c1c;margin:0 0 12px;">⚠️ WhatsApp Logged Out Alert</h2>
      <p style="font-size:15px;color:#1f2937;margin:0 0 12px;">જય સ્વામિનારાયણ,<br>તમારું <b>${label}</b> હાલમાં <b>Logout</b> થઈ ગયું છે.</p>
      <table style="width:100%;border-collapse:collapse;background:#ffffff;border-radius:8px;overflow:hidden;margin-bottom:16px;">
        <tr><td style="padding:8px 12px;border-bottom:1px solid #f3f4f6;color:#6b7280;width:130px;">WhatsApp Slot</td><td style="padding:8px 12px;border-bottom:1px solid #f3f4f6;font-weight:bold;">${label}</td></tr>
        ${prevNumber ? `<tr><td style="padding:8px 12px;border-bottom:1px solid #f3f4f6;color:#6b7280;">Phone Number</td><td style="padding:8px 12px;border-bottom:1px solid #f3f4f6;">+${prevNumber}</td></tr>` : ""}
        <tr><td style="padding:8px 12px;border-bottom:1px solid #f3f4f6;color:#6b7280;">Reason</td><td style="padding:8px 12px;border-bottom:1px solid #f3f4f6;">${reason}</td></tr>
        <tr><td style="padding:8px 12px;color:#6b7280;">Time (IST)</td><td style="padding:8px 12px;">${istTime}</td></tr>
      </table>
      <p style="font-size:14px;color:#374151;margin:0 0 16px;">Auto-Send ચાલુ રાખવા માટે નીચેનું બટન દબાવીને તરત QR Code સ્કેન કરો:</p>
      <a href="${siteUrl}" style="display:inline-block;background:#dc2626;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:bold;">Open Website &amp; Scan QR</a>
    </div>
  `;

  try {
    if (APPS_SCRIPT_MAILER_URL) {
      const resp = await fetch(APPS_SCRIPT_MAILER_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        redirect: "follow",
        body: JSON.stringify({
          secret: APPS_SCRIPT_MAILER_SECRET,
          to: WA_LOGOUT_ALERT_EMAIL,
          subject,
          text,
          html
        })
      });
      const bodyText = await resp.text();
      if (resp.ok) {
        if (session) session.lastLogoutAlertAt = now;
        console.log(`[WA-ALERT] Logout email sent via Apps Script to ${WA_LOGOUT_ALERT_EMAIL} for ${label}:`, bodyText);
        return { ok: true, via: "apps-script", to: WA_LOGOUT_ALERT_EMAIL, response: bodyText };
      }
      console.warn(`[WA-ALERT] Apps Script returned HTTP ${resp.status}:`, bodyText.slice(0, 200));
    }

    const cfg = readEmailConfig("admin");
    if (!cfg) {
      return { ok: false, error: "Neither Apps Script nor SMTP succeeded" };
    }
    const transporter = createTransporter(cfg);
    const info = await transporter.sendMail({
      from: cfg.user,
      to: WA_LOGOUT_ALERT_EMAIL,
      subject,
      text,
      html
    });
    if (session) session.lastLogoutAlertAt = now;
    console.log(`[WA-ALERT] Logout email sent via SMTP to ${WA_LOGOUT_ALERT_EMAIL} for ${label} (messageId=${info.messageId})`);
    return { ok: true, via: "smtp", to: WA_LOGOUT_ALERT_EMAIL, messageId: info.messageId };
  } catch (err) {
    console.error(`[WA-ALERT] Failed to send logout email:`, err.message);
    return { ok: false, error: err.message };
  }
}

function normalizePhoneDigits(phone) {
  const firstPart = String(phone || "").split(/[\/,]/)[0];
  let digits = firstPart.replace(/\D/g, "");
  if (!digits) return "";
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  if (digits.length === 10) return `91${digits}`;
  if (digits.length < 10 || digits.length > 15) return "";
  return digits;
}

const sendLogsByUser = new Map();

function getUserLogs(userId = "admin") {
  const uid = normalizeUserId(userId);
  if (!sendLogsByUser.has(uid)) sendLogsByUser.set(uid, []);
  return sendLogsByUser.get(uid);
}

function pushLog(userId, entry) {
  const list = getUserLogs(userId);
  list.unshift({
    time: new Date().toLocaleTimeString("en-IN", { hour12: true, timeZone: "Asia/Kolkata" }),
    ...entry
  });
  if (list.length > 50) list.length = 50;
}

const CLOUD_AUTH_BASE = (
  process.env.CLOUD_AUTH_BASE ||
  (process.env.RENDER ? "https://birthday-tracker.varnigraphic.workers.dev/api/wa-auth" : "")
).replace(/\/+$/, "");

async function restoreAuthFromCloud(cloudKey, authDir) {
  if (!CLOUD_AUTH_BASE || fs.existsSync(`${authDir}/creds.json`)) return;
  try {
    const res = await fetch(`${CLOUD_AUTH_BASE}/${encodeURIComponent(cloudKey)}`);
    if (!res.ok) return;
    const json = await res.json();
    const files = json?.data;
    if (files && typeof files === "object" && files["creds.json"]) {
      fs.mkdirSync(authDir, { recursive: true });
      for (const [fname, content] of Object.entries(files)) {
        if (typeof content === "string") {
          fs.writeFileSync(`${authDir}/${fname}`, content, "utf-8");
        }
      }
      console.log(`[WA-BOT:${cloudKey}] Restored persistent session from Cloudflare D1.`);
    }
  } catch (err) {
    console.warn(`[WA-BOT:${cloudKey}] Cloud restore skipped:`, err.message);
  }
}

let isShuttingDown = false;
let cachedWaVersion = null;
let cachedWaVersionAt = 0;

async function getBaileysVersionCached() {
  const now = Date.now();
  if (cachedWaVersion && now - cachedWaVersionAt < 6 * 60 * 60 * 1000) {
    return cachedWaVersion;
  }
  try {
    const { version } = await fetchLatestBaileysVersion();
    cachedWaVersion = version;
    cachedWaVersionAt = now;
    return version;
  } catch (err) {
    if (cachedWaVersion) return cachedWaVersion;
    throw err;
  }
}

async function syncCloudAuthNow(cloudKey, authDir) {
  if (!CLOUD_AUTH_BASE) return;
  try {
    const credsPath = `${authDir}/creds.json`;
    if (!fs.existsSync(credsPath)) return;
    const credsRaw = fs.readFileSync(credsPath, "utf-8");
    const credsParsed = JSON.parse(credsRaw);
    // Never overwrite a valid D1 session backup with an unregistered / pre-QR creds.json
    if (!credsParsed?.registered || !credsParsed?.me?.id) return;
    const files = {};
    for (const fname of fs.readdirSync(authDir)) {
      if (fname.endsWith(".json")) {
        files[fname] = fs.readFileSync(`${authDir}/${fname}`, "utf-8");
      }
    }
    await fetch(`${CLOUD_AUTH_BASE}/${encodeURIComponent(cloudKey)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data: files })
    });
  } catch {
    // Retry on next creds.update
  }
}

const cloudSyncTimers = new Map();
function scheduleCloudAuthSync(cloudKey, authDir) {
  if (!CLOUD_AUTH_BASE) return;
  clearTimeout(cloudSyncTimers.get(cloudKey));
  cloudSyncTimers.set(
    cloudKey,
    setTimeout(() => {
      syncCloudAuthNow(cloudKey, authDir);
    }, 500)
  );
}

async function clearCloudAuth(cloudKey) {
  if (!CLOUD_AUTH_BASE) return;
  try {
    await fetch(`${CLOUD_AUTH_BASE}/${encodeURIComponent(cloudKey)}`, { method: "DELETE" });
  } catch {
    // Ignore
  }
}

function createWaSession(slot, label, authDir, cloudKey) {
  const session = {
    slot,
    label,
    authDir,
    cloudKey,
    sock: null,
    isStarting: false,
    reconnectTimer: null,
    lastLogoutAlertAt: 0,
    lastStateChangeAt: Date.now(),
    state: {
      status: "initializing",
      qrDataUrl: null,
      accountInfo: null,
      lastError: null
    },
    getPublicState() {
      return { ...this.state };
    },
    async resolveJid(digits) {
      let jid = `${digits}@s.whatsapp.net`;
      try {
        if (this.sock) {
          const [exists] = await this.sock.onWhatsApp(digits);
          if (exists?.jid) jid = exists.jid;
        }
      } catch {
        // Fallback to standard JID
      }
      return jid;
    },
    async start() {
      if (this.isStarting || isShuttingDown) return;
      this.isStarting = true;
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.lastStateChangeAt = Date.now();
      this.state.status = "initializing";
      this.state.lastError = null;

      try {
        if (this.sock) {
          try {
            this.sock.end(undefined);
          } catch {
            // Ignore
          }
          this.sock = null;
        }
        await restoreAuthFromCloud(this.cloudKey, this.authDir);
        const { state: authState, saveCreds } = await useMultiFileAuthState(this.authDir);
        const version = await getBaileysVersionCached();

        const sock = makeWASocket({
          version,
          auth: authState,
          logger: pino({ level: "silent" }),
          browser: [`Birthday Tracker (${this.label})`, "Chrome", "131.0.0"],
          keepAliveIntervalMs: 25000,
          connectTimeoutMs: 60000,
          defaultQueryTimeoutMs: 60000,
          retryRequestDelayMs: 2000,
          syncFullHistory: false,
          markOnlineOnConnect: false
        });
        this.sock = sock;

        sock.ev.on("creds.update", async () => {
          await saveCreds();
          scheduleCloudAuthSync(this.cloudKey, this.authDir);
        });

        sock.ev.on("connection.update", async (update) => {
          if (this.sock !== sock) return;
          const { connection, lastDisconnect, qr } = update;

          if (qr) {
            try {
              this.state.qrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 });
              this.state.status = "qr";
              this.state.lastError = null;
              this.lastStateChangeAt = Date.now();
              console.log(`[WA-BOT:${this.slot}] QR code ready for scan.`);
            } catch (err) {
              this.state.lastError = err.message;
            }
          }

          if (connection === "open") {
            this.state.status = "ready";
            this.state.qrDataUrl = null;
            this.state.lastError = null;
            this.lastLogoutAlertAt = 0;
            this.lastStateChangeAt = Date.now();
            const rawId = sock?.user?.id || "";
            this.state.accountInfo = {
              pushname: sock?.user?.name || this.label,
              number: rawId.split(":")[0].split("@")[0]
            };
            syncCloudAuthNow(this.cloudKey, this.authDir).catch(() => {});
            console.log(`[WA-BOT:${this.slot}] Connected as:`, this.state.accountInfo.number, this.state.accountInfo.pushname);
          }

          if (connection === "close") {
            this.lastStateChangeAt = Date.now();
            if (isShuttingDown) return;
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
            const prevNumber = this.state.accountInfo?.number || "";
            this.state.qrDataUrl = null;
            this.state.accountInfo = null;

            if (shouldReconnect) {
              const delayMs = statusCode === DisconnectReason.connectionReplaced ? 10000 : 2500;
              this.state.status = "initializing";
              this.state.lastError = "Reconnecting...";
              console.log(`[WA-BOT:${this.slot}] Connection closed (${statusCode}), reconnecting in ${delayMs}ms...`);
              this.reconnectTimer = setTimeout(() => {
                this.reconnectTimer = null;
                this.isStarting = false;
                this.start();
              }, delayMs);
            } else {
              this.state.status = "disconnected";
              this.state.lastError = "Logged out. Click Reconnect to scan QR.";
              fs.rmSync(this.authDir, { recursive: true, force: true });
              await clearCloudAuth(this.cloudKey);
              console.log(`[WA-BOT:${this.slot}] Logged out.`);
              sendWaLogoutAlertEmail(
                this,
                "WhatsApp Logged Out (Phone થી Logout થયું અથવા Session બંધ થયું)",
                prevNumber
              ).catch(() => {});
            }
          }
        });
      } catch (err) {
        this.state.status = "error";
        this.state.lastError = err.message;
        console.error(`[WA-BOT:${this.slot}] Init error:`, err);
        this.reconnectTimer = setTimeout(() => {
          this.isStarting = false;
          this.start();
        }, 5000);
      } finally {
        this.isStarting = false;
      }
    },
    reconnect() {
      try {
        if (this.sock) this.sock.end(undefined);
      } catch {
        // Ignore
      }
      this.sock = null;
      this.isStarting = false;
      this.start();
    },
    async logout() {
      if (this.sock) {
        try {
          await this.sock.logout();
        } catch {
          // Ignore
        }
        try {
          this.sock.end(undefined);
        } catch {
          // Ignore
        }
      }
      this.sock = null;
      fs.rmSync(this.authDir, { recursive: true, force: true });
      await clearCloudAuth(this.cloudKey);
      this.state.accountInfo = null;
      this.state.qrDataUrl = null;
      this.isStarting = false;
      this.start();
    }
  };
  return session;
}

const userSessions = new Map();

function loadRegisteredUsers() {
  try {
    if (fs.existsSync(USERS_REGISTRY_PATH)) {
      const arr = JSON.parse(fs.readFileSync(USERS_REGISTRY_PATH, "utf-8"));
      if (Array.isArray(arr)) return arr.map(normalizeUserId);
    }
  } catch {
    // Ignore
  }
  return ["admin"];
}

function saveRegisteredUsers() {
  try {
    const ids = Array.from(userSessions.keys());
    fs.writeFileSync(USERS_REGISTRY_PATH, JSON.stringify(ids, null, 2), "utf-8");
  } catch {
    // Ignore
  }
}

function getUserSessions(userId = "admin") {
  const uid = normalizeUserId(userId);
  if (!userSessions.has(uid)) {
    const pair = {
      card: createWaSession("card", `${uid}: Card WA`, getAuthDir(uid, "card"), `${uid}_card`),
      msg: createWaSession("msg", `${uid}: Aashirvad Msg WA`, getAuthDir(uid, "msg"), `${uid}_msg`)
    };
    userSessions.set(uid, pair);
    saveRegisteredUsers();
    pair.card.start();
    pair.msg.start();
  }
  return userSessions.get(uid);
}

function getSession(userId, slot) {
  const pair = getUserSessions(userId);
  return slot === "msg" ? pair.msg : pair.card;
}

const app = express();
app.use(cors());
app.use(express.json({ limit: "50mb" }));

app.get("/", (req, res) => {
  const uid = normalizeUserId(req.query?.userId);
  const pair = getUserSessions(uid);
  res.json({
    ok: true,
    service: "sardhardham-wa-email-bot",
    userId: uid,
    status: pair.card.state.status,
    card: pair.card.state.status,
    msg: pair.msg.state.status
  });
});

app.get("/api/wa/status", (req, res) => {
  const uid = normalizeUserId(req.query?.userId);
  const pair = getUserSessions(uid);
  res.json({
    ok: true,
    userId: uid,
    status: pair.card.state.status,
    qrDataUrl: pair.card.state.qrDataUrl,
    accountInfo: pair.card.state.accountInfo,
    lastError: pair.card.state.lastError,
    card: pair.card.getPublicState(),
    msg: pair.msg.getPublicState(),
    sendLog: getUserLogs(uid)
  });
});

app.post("/api/wa/send-card", async (req, res) => {
  const uid = normalizeUserId(req.body?.userId || req.query?.userId);
  try {
    const pair = getUserSessions(uid);
    const cardSession = pair.card;
    const msgSession = pair.msg;

    if (cardSession.state.status !== "ready" || !cardSession.sock) {
      return res.status(409).json({ ok: false, error: `Card WhatsApp (${uid}) is not connected. Scan QR first.` });
    }
    const digits = normalizePhoneDigits(req.body?.phone);
    if (!digits) {
      return res.status(400).json({ ok: false, error: "Valid mobile number is required." });
    }
    const rawB64 = String(req.body?.imageBase64 || "");
    const cleanB64 = rawB64.replace(/^data:image\/\w+;base64,/, "");
    if (!cleanB64) {
      return res.status(400).json({ ok: false, error: "Card image is required." });
    }
    const caption = String(req.body?.caption || "").trim();
    const onlyCard = Boolean(req.body?.onlyCard);
    const keepCaption = Boolean(req.body?.keepCaption);
    const filename = String(req.body?.filename || "Aashirvad-Patra.png");
    const labelName = String(req.body?.name || digits);

    const cardJid = await cardSession.resolveJid(digits);
    const imgBuf = Buffer.from(cleanB64, "base64");

    const splitToMsgWa = !onlyCard && !keepCaption && Boolean(caption) && msgSession.state.status === "ready" && Boolean(msgSession.sock);

    const sentCard = await cardSession.sock.sendMessage(cardJid, {
      image: imgBuf,
      mimetype: "image/png",
      fileName: filename,
      caption: onlyCard || splitToMsgWa ? "" : caption
    });
    pushLog(uid, { to: digits, name: `[Card] ${labelName}`, ok: true });

    let sentMsgId = "";
    if (splitToMsgWa) {
      try {
        const msgJid = await msgSession.resolveJid(digits);
        const sentMsg = await msgSession.sock.sendMessage(msgJid, { text: caption });
        sentMsgId = sentMsg?.key?.id || "";
        pushLog(uid, { to: digits, name: `[Aashirvad Msg] ${labelName}`, ok: true });
      } catch (msgErr) {
        pushLog(uid, { to: digits, name: `[Aashirvad Msg] ${labelName}`, ok: false, error: msgErr.message });
        return res.status(500).json({
          ok: false,
          error: `Card sent from Admin 1, but Aashirvad Msg from Admin 2 failed: ${msgErr.message}`
        });
      }
    }

    res.json({ ok: true, id: sentCard?.key?.id || "", msgId: sentMsgId, splitSent: splitToMsgWa });
  } catch (err) {
    pushLog(uid, {
      to: String(req.body?.phone || ""),
      name: String(req.body?.name || ""),
      ok: false,
      error: err.message
    });
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/wa/send-text", async (req, res) => {
  const uid = normalizeUserId(req.body?.userId || req.query?.userId);
  try {
    const pair = getUserSessions(uid);
    const requestedSlot = req.body?.slot || req.query?.slot || "msg";
    const targetSession = requestedSlot === "card" ? pair.card : pair.msg;

    if (targetSession.state.status !== "ready" || !targetSession.sock) {
      return res.status(409).json({
        ok: false,
        error: `${requestedSlot === "card" ? "Card WhatsApp (Admin 1)" : "Aashirvad Msg WhatsApp (Admin 2)"} (${uid}) is not connected.`
      });
    }
    const digits = normalizePhoneDigits(req.body?.phone);
    const text = String(req.body?.text || "").trim();
    if (!digits || !text) {
      return res.status(400).json({ ok: false, error: "Phone and text are required." });
    }
    const jid = await targetSession.resolveJid(digits);
    const sent = await targetSession.sock.sendMessage(jid, { text });
    pushLog(uid, { to: digits, name: `[${targetSession.slot === "msg" ? "Aashirvad Msg" : "Card"}] ${String(req.body?.name || digits)}`, ok: true });
    res.json({ ok: true, id: sent?.key?.id || "" });
  } catch (err) {
    pushLog(uid, {
      to: String(req.body?.phone || ""),
      name: String(req.body?.name || ""),
      ok: false,
      error: err.message
    });
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/wa/reconnect", async (req, res) => {
  const uid = normalizeUserId(req.query?.userId || req.body?.userId);
  const slot = String(req.query?.slot || req.body?.slot || "card");
  const session = getSession(uid, slot);
  session.reconnect();
  res.json({ ok: true, userId: uid, slot: session.slot, status: "initializing" });
});

app.post("/api/wa/logout", async (req, res) => {
  try {
    const uid = normalizeUserId(req.query?.userId || req.body?.userId);
    const slot = String(req.query?.slot || req.body?.slot || "card");
    const session = getSession(uid, slot);
    await session.logout();
    res.json({ ok: true, userId: uid, slot: session.slot });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/wa/clear-log", (req, res) => {
  const uid = normalizeUserId(req.query?.userId || req.body?.userId);
  getUserLogs(uid).length = 0;
  res.json({ ok: true });
});

app.post("/api/wa/test-logout-alert", async (req, res) => {
  try {
    const uid = normalizeUserId(req.query?.userId || req.body?.userId);
    const slot = String(req.query?.slot || req.body?.slot || "card");
    const session = getSession(uid, slot);
    const result = await sendWaLogoutAlertEmail(
      session,
      "Test Alert — WhatsApp Logout Notification Active છે",
      session?.state?.accountInfo?.number || "",
      0,
      true
    );
    res.status(result.ok ? 200 : 500).json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/email/config", (req, res) => {
  const uid = normalizeUserId(req.query?.userId);
  const cfg = readEmailConfig(uid);
  if (!cfg) return res.json({ configured: false, userId: uid, user: "", host: "smtp.gmail.com", port: 465 });
  res.json({ configured: true, userId: uid, user: cfg.user, host: cfg.host, port: cfg.port });
});

app.post("/api/email/config", async (req, res) => {
  try {
    const uid = normalizeUserId(req.body?.userId || req.query?.userId);
    const user = String(req.body?.user || "").trim();
    const pass = String(req.body?.pass || "").replace(/\s+/g, "");
    const host = String(req.body?.host || "smtp.gmail.com").trim();
    const port = Number(req.body?.port || 465);
    if (!user || !pass) {
      return res.status(400).json({ ok: false, error: "Sender Email and App Password are required." });
    }
    const cfg = { user, pass, host, port };
    const transporter = createTransporter(cfg);
    await transporter.verify();
    fs.writeFileSync(getEmailConfigPath(uid), JSON.stringify(cfg, null, 2), "utf-8");
    res.json({ ok: true, userId: uid, user: cfg.user });
  } catch (err) {
    res.status(400).json({ ok: false, error: `SMTP Login Failed: ${err.message}` });
  }
});

app.post("/api/email/send", async (req, res) => {
  try {
    const uid = normalizeUserId(req.body?.userId || req.query?.userId);
    const cfg = readEmailConfig(uid);
    if (!cfg) {
      return res.status(409).json({ ok: false, error: "Email SMTP is not configured yet. Set up Gmail App Password first." });
    }
    const toList = Array.isArray(req.body?.to)
      ? req.body.to.map((e) => String(e).trim()).filter(Boolean)
      : String(req.body?.to || "").split(",").map((e) => e.trim()).filter(Boolean);
    if (toList.length === 0) {
      return res.status(400).json({ ok: false, error: "At least one recipient email is required." });
    }
    const subject = String(req.body?.subject || "🎂 Today's Birthday Cards & List");
    const text = String(req.body?.text || "");
    const rawAttachments = Array.isArray(req.body?.attachments) ? req.body.attachments : [];
    const attachments = rawAttachments
      .map((att, idx) => {
        const raw = String(att?.imageBase64 || "");
        const isJpeg = raw.startsWith("data:image/jpeg") || String(att?.filename || "").toLowerCase().endsWith(".jpg");
        const cleanB64 = raw.replace(/^data:image\/\w+;base64,/, "");
        if (!cleanB64) return null;
        return {
          filename: String(att?.filename || `card-${idx + 1}.${isJpeg ? "jpg" : "png"}`),
          content: Buffer.from(cleanB64, "base64"),
          contentType: isJpeg ? "image/jpeg" : "image/png"
        };
      })
      .filter(Boolean);

    console.log(`[EMAIL] Sending 1 email to [${toList.join(", ")}] with ${attachments.length} attachment(s)...`);
    const transporter = createTransporter(cfg);
    const info = await transporter.sendMail({
      from: `"Sardhardham Birthday Tracker" <${cfg.user}>`,
      to: toList.join(", "),
      subject,
      text,
      attachments
    });
    console.log(`[EMAIL] Sent! messageId=${info.messageId}`);
    res.json({ ok: true, messageId: info.messageId, sentTo: toList.length });
  } catch (err) {
    console.error(`[EMAIL] Send error:`, err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ===== 24x7 Server-Side Card Renderer & Cloud Auto-Send Cron =====
const CLOUD_SITE_BASE = (
  process.env.CLOUD_SITE_BASE ||
  (process.env.RENDER ? "https://birthday-tracker.varnigraphic.workers.dev" : "")
).replace(/\/+$/, "");

const DEFAULT_WISH_TEMPLATE = `જય સ્વામિનારાયણ {NAME},\n\nઆપને જન્મદિવસની ખૂબ ખૂબ શુભેચ્છાઓ!\nભગવાન શ્રી સ્વામિનારાયણ આપને નિરામય દીર્ઘ આયુષ્ય અને સુખ-શાંતિ અર્પે તેવી પ્રાર્થના.`;

function escapeXml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function getIstNow() {
  const now = new Date();
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).formatToParts(now);
  const map = {};
  for (const p of parts) map[p.type] = p.value;
  const hh = map.hour === "24" ? "00" : map.hour;
  return {
    todayStr: `${map.year}-${map.month}-${map.day}`,
    hm: `${hh}:${map.minute}`,
    day: Number(map.day),
    month: Number(map.month)
  };
}

let cachedTemplateBuf = null;
async function getCardTemplateBuffer() {
  if (cachedTemplateBuf) return cachedTemplateBuf;
  const localPath = path.resolve("card-template.jpg");
  if (fs.existsSync(localPath)) {
    cachedTemplateBuf = fs.readFileSync(localPath);
    return cachedTemplateBuf;
  }
  if (CLOUD_SITE_BASE) {
    const res = await fetch(`${CLOUD_SITE_BASE}/card-template.jpg`);
    if (res.ok) {
      cachedTemplateBuf = Buffer.from(await res.arrayBuffer());
      return cachedTemplateBuf;
    }
  }
  return null;
}

async function renderCardPngServer(name) {
  const tplBuf = await getCardTemplateBuffer();
  if (!tplBuf || !sharpMod) return null;
  const displayName = String(name || "").trim();
  // Estimate width & auto-scale font size (28 down to 16) to fit cleanly within 320px
  let fontSize = 28;
  while (fontSize > 16 && displayName.length * fontSize * 0.62 > 320) {
    fontSize -= 1;
  }
  const svg = `<svg width="791" height="1024" xmlns="http://www.w3.org/2000/svg">
    <text x="590" y="312" text-anchor="middle" font-family="Hind Vadodara, Lohit Gujarati, Noto Sans Gujarati, sans-serif" font-size="${fontSize}" font-weight="700" fill="#6d1632">${escapeXml(displayName)}</text>
  </svg>`;
  return sharpMod(tplBuf)
    .resize(791, 1024)
    .composite([{ input: Buffer.from(svg), top: 0, left: 0 }])
    .png()
    .toBuffer();
}

function buildWishTextServer(person, template) {
  const tpl = typeof template === "string" && template.trim() ? template : DEFAULT_WISH_TEMPLATE;
  return tpl
    .replaceAll("{NAME}", person.name || "")
    .replaceAll("{PHONE}", person.phone || "");
}

let cloudCronRunning = false;
async function runCloudAutoSendTick() {
  if (!CLOUD_SITE_BASE || cloudCronRunning) return;
  cloudCronRunning = true;
  try {
    const ist = getIstNow();
    // Discover all registered users from D1 + local registry
    let userIds = Array.from(userSessions.keys());
    try {
      const adminSettingsRes = await fetch(`${CLOUD_SITE_BASE}/api/settings?userId=admin`);
      if (adminSettingsRes.ok) {
        const adminSettings = await adminSettingsRes.json();
        if (Array.isArray(adminSettings.usersRegistry)) {
          for (const u of adminSettings.usersRegistry) {
            if (u?.id) userIds.push(normalizeUserId(u.id));
          }
        }
      }
    } catch {
      // Continue with known sessions
    }
    userIds = Array.from(new Set(userIds));

    for (const uid of userIds) {
      try {
        const sRes = await fetch(`${CLOUD_SITE_BASE}/api/settings?userId=${encodeURIComponent(uid)}`);
        if (!sRes.ok) continue;
        const settings = await sRes.json();
        const sched = settings?.waSchedule;
        if (!sched || !sched.enabled) continue;

        const target1 = sched.target === "direct" ? "direct" : "admins";
        const target2 = sched.msgTarget || "direct";
        const dueCard = sched.lastSentDate !== ist.todayStr && ist.hm === sched.time;
        const dueMsg = target2 !== "off" && sched.lastMsgSentDate !== ist.todayStr && ist.hm === (sched.msgTime || sched.time);
        if (!dueCard && !dueMsg) continue;

        const pair = getUserSessions(uid);
        const bRes = await fetch(`${CLOUD_SITE_BASE}/api/birthdays?userId=${encodeURIComponent(uid)}`);
        if (!bRes.ok) continue;
        const bData = await bRes.json();
        const todayList = (bData.records || []).filter(
          (r) => Number(r.day) === ist.day && Number(r.month) === ist.month
        );
        if (todayList.length === 0) continue;

        const admins = Array.isArray(settings.admins) ? settings.admins : [];
        const wishTpl = settings.directWishTemplate || DEFAULT_WISH_TEMPLATE;

        if (dueCard && (pair.card.state.status !== "ready" || !pair.card.sock)) {
          sendWaLogoutAlertEmail(
            pair.card,
            "Scheduled Auto-Send સમયે Card WhatsApp Logged Out / કનેક્ટ નથી (QR સ્કેન બાકી)",
            "",
            6 * 60 * 60 * 1000
          ).catch(() => {});
        }
        if (dueMsg && (pair.msg.state.status !== "ready" || !pair.msg.sock)) {
          sendWaLogoutAlertEmail(
            pair.msg,
            "Scheduled Auto-Send સમયે Aashirvad Msg WhatsApp Logged Out / કનેક્ટ નથી (QR સ્કેન બાકી)",
            "",
            6 * 60 * 60 * 1000
          ).catch(() => {});
        }

        if (dueCard && pair.card.state.status === "ready" && pair.card.sock) {
          sched.lastSentDate = ist.todayStr;
          await fetch(`${CLOUD_SITE_BASE}/api/settings`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ userId: uid, waSchedule: sched })
          }).catch(() => {});

          if (target1 === "direct") {
            for (const person of todayList) {
              const digits = normalizePhoneDigits(person.phone);
              if (!digits) continue;
              try {
                const imgBuf = await renderCardPngServer(person.name);
                if (!imgBuf) continue;
                const jid = await pair.card.resolveJid(digits);
                await pair.card.sock.sendMessage(jid, {
                  image: imgBuf,
                  mimetype: "image/png",
                  fileName: `${person.name}-Aashirvad-Patra.png`,
                  caption: ""
                });
                pushLog(uid, { to: digits, name: `[Auto-Card] ${person.name}`, ok: true });
                await new Promise((r) => setTimeout(r, 1800));
              } catch (err) {
                pushLog(uid, { to: digits, name: `[Auto-Card] ${person.name}`, ok: false, error: err.message });
              }
            }
          } else {
            const cardAdmins = admins.filter(
              (a) => normalizePhoneDigits(a.phone) && (a.mode || "both") !== "msg"
            );
            for (const person of todayList) {
              const imgBuf = await renderCardPngServer(person.name);
              if (!imgBuf) continue;
              const caption = person.phone ? `${person.name}\n${person.phone}` : person.name;
              for (const adm of cardAdmins) {
                const digits = normalizePhoneDigits(adm.phone);
                try {
                  const jid = await pair.card.resolveJid(digits);
                  await pair.card.sock.sendMessage(jid, {
                    image: imgBuf,
                    mimetype: "image/png",
                    fileName: `${person.name}-Aashirvad-Patra.png`,
                    caption
                  });
                  pushLog(uid, { to: digits, name: `[Auto-Card] ${person.name} -> ${adm.name}`, ok: true });
                  await new Promise((r) => setTimeout(r, 1800));
                } catch (err) {
                  pushLog(uid, { to: digits, name: `[Auto-Card] ${person.name} -> ${adm.name}`, ok: false, error: err.message });
                }
              }
            }
          }
        }

        if (dueMsg && pair.msg.state.status === "ready" && pair.msg.sock) {
          sched.lastMsgSentDate = ist.todayStr;
          await fetch(`${CLOUD_SITE_BASE}/api/settings`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ userId: uid, waSchedule: sched })
          }).catch(() => {});

          if (target2 === "admins") {
            const msgAdmins = admins.filter(
              (a) => normalizePhoneDigits(a.phone) && (a.mode || "both") !== "card"
            );
            for (const person of todayList) {
              const text = buildWishTextServer(person, wishTpl);
              for (const adm of msgAdmins) {
                const digits = normalizePhoneDigits(adm.phone);
                try {
                  const jid = await pair.msg.resolveJid(digits);
                  await pair.msg.sock.sendMessage(jid, { text });
                  pushLog(uid, { to: digits, name: `[Auto-Msg] ${person.name} -> ${adm.name}`, ok: true });
                  await new Promise((r) => setTimeout(r, 1800));
                } catch (err) {
                  pushLog(uid, { to: digits, name: `[Auto-Msg] ${person.name} -> ${adm.name}`, ok: false, error: err.message });
                }
              }
            }
          } else {
            for (const person of todayList) {
              const digits = normalizePhoneDigits(person.phone);
              if (!digits) continue;
              const text = buildWishTextServer(person, wishTpl);
              try {
                const jid = await pair.msg.resolveJid(digits);
                await pair.msg.sock.sendMessage(jid, { text });
                pushLog(uid, { to: digits, name: `[Auto-Msg] ${person.name}`, ok: true });
                await new Promise((r) => setTimeout(r, 1800));
              } catch (err) {
                pushLog(uid, { to: digits, name: `[Auto-Msg] ${person.name}`, ok: false, error: err.message });
              }
            }
          }
        }
      } catch (userErr) {
        console.error(`[AUTO-CRON:${uid}] Error:`, userErr.message);
      }
    }
  } finally {
    cloudCronRunning = false;
  }
}

app.listen(PORT, () => {
  console.log(`[WA-BOT] Multi-User Dual-WhatsApp Baileys API listening on http://localhost:${PORT}`);
  for (const uid of loadRegisteredUsers()) {
    getUserSessions(uid);
  }

  // Watchdog: keep all users' sessions alive and auto-recover only if truly stuck > 90s
  setInterval(() => {
    if (isShuttingDown) return;
    const now = Date.now();
    for (const pair of userSessions.values()) {
      for (const s of [pair.card, pair.msg]) {
        if (
          (s.state.status === "error" || s.state.status === "initializing") &&
          !s.isStarting &&
          !s.reconnectTimer &&
          now - (s.lastStateChangeAt || 0) > 90000
        ) {
          console.log(`[WA-BOT:${s.label}] Watchdog recovering stuck session (${s.state.status})...`);
          s.start();
        }
      }
    }
  }, 60000);

  // Graceful shutdown: flush auth keys to Cloudflare D1 and close sockets cleanly without logout
  async function gracefulShutdown(signal) {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`[WA-BOT] Received ${signal}, flushing sessions to D1 and closing sockets...`);
    const flushPromises = [];
    for (const pair of userSessions.values()) {
      for (const s of [pair.card, pair.msg]) {
        clearTimeout(s.reconnectTimer);
        s.reconnectTimer = null;
        flushPromises.push(syncCloudAuthNow(s.cloudKey, s.authDir));
        try {
          if (s.sock) s.sock.end(undefined);
        } catch {
          // Ignore
        }
      }
    }
    await Promise.race([Promise.allSettled(flushPromises), new Promise((r) => setTimeout(r, 2500))]);
    process.exit(0);
  }
  process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
  process.on("SIGINT", () => gracefulShutdown("SIGINT"));

  // 24x7 Cloud Auto-Send Cron (runs every 30s in IST, even when browser/PC is closed)
  if (CLOUD_SITE_BASE) {
    console.log(`[AUTO-CRON] 24x7 Cloud Auto-Send enabled against ${CLOUD_SITE_BASE}`);
    setInterval(runCloudAutoSendTick, 30000);
  }
});
