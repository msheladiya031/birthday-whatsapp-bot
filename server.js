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
const AUTH_DIR = `${DATA_DIR}/baileys_auth`;
const EMAIL_CONFIG_PATH = `${DATA_DIR}/email_config.json`;

function readEmailConfig() {
  try {
    if (fs.existsSync(EMAIL_CONFIG_PATH)) {
      const raw = JSON.parse(fs.readFileSync(EMAIL_CONFIG_PATH, "utf-8"));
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
    // Fallback to env
  }
  if (process.env.SMTP_USER && process.env.SMTP_PASS) {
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

const state = {
  status: "initializing",
  qrDataUrl: null,
  accountInfo: null,
  lastError: null,
  sendLog: []
};

function pushLog(entry) {
  state.sendLog.unshift({
    time: new Date().toLocaleTimeString("en-IN", { hour12: true }),
    ...entry
  });
  if (state.sendLog.length > 50) state.sendLog.length = 50;
}

let sock = null;
let isStarting = false;
let reconnectTimer = null;

async function startSocket() {
  if (isStarting) return;
  isStarting = true;
  clearTimeout(reconnectTimer);
  state.status = "initializing";
  state.lastError = null;

  try {
    const { state: authState, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
      version,
      auth: authState,
      logger: pino({ level: "silent" }),
      browser: ["Birthday Tracker", "Chrome", "131.0.0"]
    });

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          state.qrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 });
          state.status = "qr";
          state.lastError = null;
          console.log("[WA-BOT] QR code ready for scan.");
        } catch (err) {
          state.lastError = err.message;
        }
      }

      if (connection === "open") {
        state.status = "ready";
        state.qrDataUrl = null;
        state.lastError = null;
        const rawId = sock?.user?.id || "";
        state.accountInfo = {
          pushname: sock?.user?.name || "WhatsApp",
          number: rawId.split(":")[0].split("@")[0]
        };
        console.log("[WA-BOT] Connected as:", state.accountInfo.number, state.accountInfo.pushname);
      }

      if (connection === "close") {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
        state.qrDataUrl = null;
        state.accountInfo = null;

        if (shouldReconnect) {
          state.status = "initializing";
          state.lastError = "Reconnecting...";
          console.log("[WA-BOT] Connection closed, reconnecting in 2s...", statusCode);
          reconnectTimer = setTimeout(() => {
            isStarting = false;
            startSocket();
          }, 2000);
        } else {
          state.status = "disconnected";
          state.lastError = "Logged out. Click Reconnect to scan QR.";
          fs.rmSync(AUTH_DIR, { recursive: true, force: true });
          console.log("[WA-BOT] Logged out.");
        }
      }
    });
  } catch (err) {
    state.status = "error";
    state.lastError = err.message;
    console.error("[WA-BOT] Init error:", err);
  } finally {
    isStarting = false;
  }
}

const app = express();
app.use(cors());
app.use(express.json({ limit: "50mb" }));

app.get("/", (_req, res) => {
  res.json({ ok: true, service: "sardhardham-wa-email-bot", status: state.status });
});

app.get("/api/wa/status", (_req, res) => {
  res.json({
    ok: true,
    status: state.status,
    qrDataUrl: state.qrDataUrl,
    accountInfo: state.accountInfo,
    lastError: state.lastError,
    sendLog: state.sendLog
  });
});

app.post("/api/wa/send-card", async (req, res) => {
  try {
    if (state.status !== "ready" || !sock) {
      return res.status(409).json({ ok: false, error: "WhatsApp is not connected. Scan QR first." });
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
    const caption = String(req.body?.caption || "");
    const filename = String(req.body?.filename || "Aashirvad-Patra.png");
    const labelName = String(req.body?.name || digits);

    let jid = `${digits}@s.whatsapp.net`;
    try {
      const [exists] = await sock.onWhatsApp(digits);
      if (exists?.jid) jid = exists.jid;
    } catch {
      // Fallback to standard JID
    }

    const imgBuf = Buffer.from(cleanB64, "base64");
    const sent = await sock.sendMessage(jid, {
      image: imgBuf,
      mimetype: "image/png",
      fileName: filename,
      caption
    });

    pushLog({ to: digits, name: labelName, ok: true });
    res.json({ ok: true, id: sent?.key?.id || "" });
  } catch (err) {
    pushLog({
      to: String(req.body?.phone || ""),
      name: String(req.body?.name || ""),
      ok: false,
      error: err.message
    });
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/wa/send-text", async (req, res) => {
  try {
    if (state.status !== "ready" || !sock) {
      return res.status(409).json({ ok: false, error: "WhatsApp is not connected. Scan QR first." });
    }
    const digits = normalizePhoneDigits(req.body?.phone);
    const text = String(req.body?.text || "").trim();
    if (!digits || !text) {
      return res.status(400).json({ ok: false, error: "Phone and text are required." });
    }
    const jid = `${digits}@s.whatsapp.net`;
    const sent = await sock.sendMessage(jid, { text });
    pushLog({ to: digits, name: String(req.body?.name || digits), ok: true });
    res.json({ ok: true, id: sent?.key?.id || "" });
  } catch (err) {
    pushLog({
      to: String(req.body?.phone || ""),
      name: String(req.body?.name || ""),
      ok: false,
      error: err.message
    });
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/wa/reconnect", async (_req, res) => {
  try {
    if (sock) sock.end(undefined);
  } catch {
    // Ignore
  }
  isStarting = false;
  startSocket();
  res.json({ ok: true, status: "initializing" });
});

app.post("/api/wa/logout", async (_req, res) => {
  try {
    if (sock) {
      try {
        await sock.logout();
      } catch {
        // Ignore
      }
      try {
        sock.end(undefined);
      } catch {
        // Ignore
      }
    }
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    state.accountInfo = null;
    state.qrDataUrl = null;
    isStarting = false;
    startSocket();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/wa/clear-log", (_req, res) => {
  state.sendLog = [];
  res.json({ ok: true });
});

app.get("/api/email/config", (_req, res) => {
  const cfg = readEmailConfig();
  if (!cfg) return res.json({ configured: false, user: "", host: "smtp.gmail.com", port: 465 });
  res.json({ configured: true, user: cfg.user, host: cfg.host, port: cfg.port });
});

app.post("/api/email/config", async (req, res) => {
  try {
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
    fs.writeFileSync(EMAIL_CONFIG_PATH, JSON.stringify(cfg, null, 2), "utf-8");
    res.json({ ok: true, user: cfg.user });
  } catch (err) {
    res.status(400).json({ ok: false, error: `SMTP Login Failed: ${err.message}` });
  }
});

app.post("/api/email/send", async (req, res) => {
  try {
    const cfg = readEmailConfig();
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
  console.log(`[WA-BOT] Baileys API listening on http://localhost:${PORT}`);
  startSocket();
});
