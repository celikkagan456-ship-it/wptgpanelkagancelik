const express = require("express");
const bodyParser = require("body-parser");
const TelegramBot = require("node-telegram-bot-api");
const { TelegramClient } = require("telegram");
const { StringSession } = require("telegram/sessions");
const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason
} = require("@whiskeysockets/baileys");
const QRCode = require("qrcode");
const pino = require("pino");
const fs = require("fs");
const path = require("path");

const app = express();
app.use(bodyParser.json({ limit: "2mb" }));
app.use(express.static(path.join(__dirname, "public")));

const DATA_DIR = path.join(__dirname, "data");
const CONFIG_FILE = path.join(DATA_DIR, "config.json");
const WA_AUTH_DIR = path.join(DATA_DIR, "wa-auth");

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(WA_AUTH_DIR)) fs.mkdirSync(WA_AUTH_DIR, { recursive: true });

const workers = new Map();     // Aktif gönderim döngüleri (bot, userbot, whatsapp)
const waSessions = new Map();  // WhatsApp soket & QR durumları
let logs = [];

function log(msg) {
    const time = new Date().toLocaleTimeString("tr-TR");
    const line = `[${time}] ${msg}`;
    console.log(line);
    logs.push(line);
    if (logs.length > 200) logs.shift();
}

function normalizeList(input, splitLines = false) {
    if (!input) return [];
    const regex = splitLines ? /\r?\n|,/ : /,/;
    if (typeof input === "string") {
        return input.split(regex).map(i => i.trim()).filter(Boolean);
    }
    if (Array.isArray(input)) {
        return input.map(i => String(i).trim()).filter(Boolean);
    }
    return [];
}

function parsePeer(rawPeer) {
    const val = String(rawPeer).trim();
    if (/^-?\d+$/.test(val)) {
        try { return BigInt(val); } catch { return Number(val); }
    }
    return val;
}

function formatWaJid(raw) {
    const val = String(raw).trim();
    if (val.includes("@")) return val;
    const digits = val.replace(/\D/g, "");
    return digits ? `${digits}@s.whatsapp.net` : "";
}

function readSavedConfig() {
    try {
        if (fs.existsSync(CONFIG_FILE)) {
            return JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
        }
    } catch (e) {}
    return { apiId: "", apiHash: "", bots: [], userbots: [], whatsapps: [] };
}

function writeSavedConfig(data) {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(data, null, 2), "utf8");
}

// WHATSAPP OTURUMU BAŞLAT / QR ÜRET
async function ensureWaConnection(id) {
    const existing = waSessions.get(id);
    if (existing && existing.connected && existing.sock) {
        return existing;
    }

    const authPath = path.join(WA_AUTH_DIR, id.replace(/[^a-zA-Z0-9_-]/g, "_"));
    if (!fs.existsSync(authPath)) fs.mkdirSync(authPath, { recursive: true });

    const { state, saveCreds } = await useMultiFileAuthState(authPath);

    const sessionInfo = {
        id,
        sock: null,
        qr: null,
        connected: false,
        status: "CONNECTING"
    };
    waSessions.set(id, sessionInfo);

    const sock = makeWASocket({
        auth: state,
        logger: pino({ level: "silent" }),
        printQRInTerminal: false
    });

    sessionInfo.sock = sock;

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            try {
                sessionInfo.qr = await QRCode.toDataURL(qr);
                sessionInfo.status = "QR_READY";
                sessionInfo.connected = false;
                log(`[WA ${id}] QR kod hazır, telefonundan okut.`);
            } catch (err) {
                log(`[WA ${id}] QR oluşturma hatası: ${err.message}`);
            }
        }

        if (connection === "open") {
            sessionInfo.connected = true;
            sessionInfo.qr = null;
            sessionInfo.status = "CONNECTED";
            log(`[WA ${id}] WhatsApp hesabı bağlandı.`);
        }

        if (connection === "close") {
            sessionInfo.connected = false;
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const loggedOut = statusCode === DisconnectReason.loggedOut;

            if (loggedOut) {
                sessionInfo.status = "LOGGED_OUT";
                sessionInfo.qr = null;
                log(`[WA ${id}] Oturum kapatıldı, tekrar QR okutmalısın.`);
                await stopWorker(id);
            } else {
                sessionInfo.status = "RECONNECTING";
                log(`[WA ${id}] Bağlantı koptu, yeniden bağlanılıyor...`);
                setTimeout(() => {
                    if (waSessions.has(id)) ensureWaConnection(id);
                }, 3000);
            }
        }
    });

    return sessionInfo;
}

async function stopWorker(id) {
    const w = workers.get(id);
    if (!w) return false;

    w.running = false;
    if (w.timer) {
        clearTimeout(w.timer);
        w.timer = null;
    }
    if (w.type === "userbot" && w.client) {
        try { await w.client.disconnect(); } catch (e) {}
    }
    workers.delete(id);
    log(`Durduruldu: ${w.label}`);
    return true;
}

async function startSingleWorker(item, apiId, apiHash) {
    const id = String(item.id || "").trim();
    const mode = item.mode === "userbot" ? "userbot" : (item.mode === "whatsapp" ? "whatsapp" : "bot");
    const chatList = normalizeList(item.chatId, false);
    const messageList = normalizeList(item.messages, true);
    const waitSeconds = Math.max(1, Number(item.delay) || 3);

    if (!id) throw new Error("Geçersiz kart ID.");
    if (chatList.length === 0 || messageList.length === 0) {
        throw new Error("Hedef (Chat ID / Numara) veya mesaj havuzu boş.");
    }

    if (workers.has(id)) {
        await stopWorker(id);
    }

    const worker = {
        id,
        type: mode,
        label: item.name ? `[${mode.toUpperCase()}] ${item.name}` : `[${mode.toUpperCase()}] ${id}`,
        chatList,
        rawChatList: chatList,
        messageList,
        messageIndex: 0,
        waitSeconds,
        running: true,
        timer: null,
        bot: null,
        client: null,
        waId: null
    };

    if (mode === "bot") {
        const token = String(item.token || "").trim();
        if (!token) throw new Error("Bot token boş.");

        const bot = new TelegramBot(token, { polling: false });
        const me = await bot.getMe();
        worker.bot = bot;
        worker.label = `[BOT] @${me.username}`;
    } else if (mode === "userbot") {
        const sessionString = String(item.sessionString || "").trim();
        const finalApiId = Number(apiId || process.env.TG_API_ID);
        const finalApiHash = String(apiHash || process.env.TG_API_HASH || "").trim();

        if (!sessionString) throw new Error("Session string boş.");
        if (!finalApiId || !finalApiHash) throw new Error("API ID ve API Hash girilmeli.");

        const client = new TelegramClient(new StringSession(sessionString), finalApiId, finalApiHash, {
            connectionRetries: 5
        });
        await client.connect();
        const authorized = await client.isUserAuthorized();
        if (!authorized) {
            await client.disconnect();
            throw new Error("Session yetkili değil.");
        }
        const me = await client.getMe();
        const tag = me?.username ? `@${me.username}` : (me?.firstName || id);
        worker.client = client;
        worker.label = `[USER] ${tag}`;
        worker.chatList = chatList.map(parsePeer);
    } else if (mode === "whatsapp") {
        const waInfo = waSessions.get(id);
        if (!waInfo || !waInfo.connected || !waInfo.sock) {
            throw new Error("Önce 'QR Bağla' butonuyla WhatsApp hesabına giriş yap.");
        }
        const jids = chatList.map(formatWaJid).filter(Boolean);
        if (jids.length === 0) throw new Error("Geçerli telefon numarası veya grup JID gir.");
        worker.waId = id;
        worker.chatList = jids;
    }

    workers.set(id, worker);
    log(`Başlatıldı: ${worker.label} (${worker.chatList.length} hedef, ${messageList.length} mesaj, ${waitSeconds} sn)`);

    async function cycle() {
        if (!worker.running) return;
        const msg = worker.messageList[worker.messageIndex];

        for (let i = 0; i < worker.chatList.length; i++) {
            if (!worker.running) break;
            const target = worker.chatList[i];
            const rawTarget = worker.rawChatList[i];

            try {
                if (worker.type === "bot") {
                    await worker.bot.sendMessage(target, msg);
                } else if (worker.type === "userbot") {
                    await worker.client.sendMessage(target, { message: msg });
                } else if (worker.type === "whatsapp") {
                    const waInfo = waSessions.get(worker.waId);
                    if (!waInfo || !waInfo.connected || !waInfo.sock) {
                        throw new Error("WhatsApp bağlantısı aktif değil.");
                    }
                    await waInfo.sock.sendMessage(target, { text: msg });
                }
                log(`${worker.label} -> ${rawTarget}: ${msg}`);
            } catch (err) {
                log(`Hata [${worker.label} -> ${rawTarget}]: ${err.message}`);
            }
        }

        worker.messageIndex = (worker.messageIndex + 1) % worker.messageList.length;
        if (worker.running) {
            worker.timer = setTimeout(cycle, worker.waitSeconds * 1000);
        }
    }

    worker.timer = setTimeout(cycle, worker.waitSeconds * 1000);
    return { id, label: worker.label };
}

// AYARLAR
app.get("/config", (req, res) => {
    res.json(readSavedConfig());
});

app.post("/config", (req, res) => {
    try {
        writeSavedConfig(req.body || {});
        res.json({ status: "saved" });
    } catch (err) {
        res.status(500).json({ status: "error", message: err.message });
    }
});

// WHATSAPP QR BAĞLA
app.post("/wa/connect", async (req, res) => {
    try {
        const id = String(req.body.id || "").trim();
        if (!id) return res.json({ status: "error", message: "Geçersiz kart ID." });
        await ensureWaConnection(id);
        res.json({ status: "connecting", id });
    } catch (err) {
        log(`WhatsApp bağlanma hatası: ${err.message}`);
        res.json({ status: "error", message: err.message });
    }
});

// BAĞLI WHATSAPP HESABINDAKİ GRUPLARI LİSTELE
app.post("/wa/groups", async (req, res) => {
    try {
        const id = String(req.body.id || "").trim();
        const waInfo = waSessions.get(id);

        if (!waInfo || !waInfo.connected || !waInfo.sock) {
            return res.json({
                status: "error",
                message: "Önce 'QR Bağla' ile WhatsApp hesabına giriş yapmalısın."
            });
        }

        const groupsObj = await waInfo.sock.groupFetchAllParticipating();
        const groups = Object.values(groupsObj || {})
            .map(g => ({
                jid: g.id,
                subject: g.subject || "İsimsiz Grup",
                size: g.participants ? g.participants.length : 0
            }))
            .sort((a, b) => a.subject.localeCompare(b.subject, "tr"));

        log(`[WA ${id}] ${groups.length} grup listelendi.`);
        res.json({ status: "ok", groups });
    } catch (err) {
        log(`WhatsApp grup listeleme hatası: ${err.message}`);
        res.json({ status: "error", message: err.message });
    }
});

// TEKİL BAŞLAT / DURDUR
app.post("/start-one", async (req, res) => {
    try {
        const { item, apiId, apiHash } = req.body;
        const info = await startSingleWorker(item, apiId, apiHash);
        res.json({ status: "started", ...info });
    } catch (err) {
        log(`Başlatma hatası: ${err.message}`);
        res.json({ status: "error", message: err.message });
    }
});

app.post("/stop-one", async (req, res) => {
    const { id } = req.body;
    await stopWorker(String(id || ""));
    res.json({ status: "stopped", id });
});

app.post("/stop-all", async (req, res) => {
    const ids = Array.from(workers.keys());
    for (const id of ids) {
        await stopWorker(id);
    }
    log("Tüm aktif birimler durduruldu.");
    res.json({ status: "stopped_all" });
});

// LOG + DURUM + WA QR
app.get("/logs", (req, res) => {
    const activeIds = Array.from(workers.keys());
    const waStates = {};
    for (const [id, info] of waSessions.entries()) {
        waStates[id] = {
            status: info.status,
            connected: info.connected,
            qr: info.qr
        };
    }
    res.json({ logs, activeIds, waStates });
});

app.get("/", (req, res) => {
    res.sendFile(path.join(__dirname, "public", "index.html"));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, "0.0.0.0", () => {
    console.log("Server çalışıyor: " + PORT);
});
