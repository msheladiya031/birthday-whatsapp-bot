import fs from "node:fs";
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

const cloudSyncTimers = new Map();
function scheduleCloudAuthSync(cloudKey, authDir) {
  if (!CLOUD_AUTH_BASE) return;
  clearTimeout(cloudSyncTimers.get(cloudKey));
  cloudSyncTimers.set(
    cloudKey,
    setTimeout(async () => {
      try {
        if (!fs.existsSync(`${authDir}/creds.json`)) return;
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
    }, 3000)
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
      if (this.isStarting) return;
      this.isStarting = true;
      clearTimeout(this.reconnectTimer);
      this.state.status = "initializing";
      this.state.lastError = null;

      try {
        await restoreAuthFromCloud(this.cloudKey, this.authDir);
        const { state: authState, saveCreds } = await useMultiFileAuthState(this.authDir);
        const { version } = await fetchLatestBaileysVersion();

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
              console.log(`[WA-BOT:${this.slot}] QR code ready for scan.`);
            } catch (err) {
              this.state.lastError = err.message;
            }
          }

          if (connection === "open") {
            this.state.status = "ready";
            this.state.qrDataUrl = null;
            this.state.lastError = null;
            const rawId = sock?.user?.id || "";
            this.state.accountInfo = {
              pushname: sock?.user?.name || this.label,
              number: rawId.split(":")[0].split("@")[0]
            };
            console.log(`[WA-BOT:${this.slot}] Connected as:`, this.state.accountInfo.number, this.state.accountInfo.pushname);
          }

          if (connection === "close") {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
            this.state.qrDataUrl = null;
            this.state.accountInfo = null;

            if (shouldReconnect) {
              this.state.status = "initializing";
              this.state.lastError = "Reconnecting...";
              console.log(`[WA-BOT:${this.slot}] Connection closed, reconnecting in 2s...`, statusCode);
              this.reconnectTimer = setTimeout(() => {
                this.isStarting = false;
                this.start();
              }, 2000);
            } else {
              this.state.status = "disconnected";
              this.state.lastError = "Logged out. Click Reconnect to scan QR.";
              fs.rmSync(this.authDir, { recursive: true, force: true });
              console.log(`[WA-BOT:${this.slot}] Logged out.`);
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
    const targetSession =
      requestedSlot === "card"
        ? pair.card
        : pair.msg.state.status === "ready" && pair.msg.sock
        ? pair.msg
        : pair.card;

    if (targetSession.state.status !== "ready" || !targetSession.sock) {
      return res.status(409).json({ ok: false, error: `WhatsApp (${uid}) is not connected. Scan QR first.` });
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

app.listen(PORT, () => {
  console.log(`[WA-BOT] Multi-User Dual-WhatsApp Baileys API listening on http://localhost:${PORT}`);
  for (const uid of loadRegisteredUsers()) {
    getUserSessions(uid);
  }

  // Watchdog: keep all users' sessions alive and auto-recover from transient network drops
  setInterval(() => {
    for (const pair of userSessions.values()) {
      for (const s of [pair.card, pair.msg]) {
        if ((s.state.status === "error" || s.state.status === "initializing") && !s.isStarting) {
          console.log(`[WA-BOT:${s.label}] Watchdog recovering stuck session (${s.state.status})...`);
          s.start();
        }
      }
    }
  }, 60000);
});
