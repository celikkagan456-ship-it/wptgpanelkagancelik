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

const workers = new Map();
const waSessions = new Map();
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

function cleanPhoneForPairing(raw) {
    let digits = String(raw || "").replace(/\D/g, "");
    if (digits.startsWith("00")) digits = digits.slice(2);
    if (digits.length === 11 && digits.startsWith("0")) {
        digits = "9" + digits;
    } else if (digits.length === 10 && digits.startsWith("5")) {
        digits = "90" + digits;
    }
    return digits;
}

function getWaAuthPath(id) {
    return path.join(WA_AUTH_DIR, id.replace(/[^a-zA-Z0-9_-]/g, "_"));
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

function clearWaAuthFolder(id) {
    const authPath = getWaAuthPath(id);
    if (fs.existsSync(authPath)) {
        fs.rmSync(authPath, { recursive: true, force: true });
    }
    fs.mkdirSync(authPath, { recursive: true });
}

async function createPairingSocket(id, pairingPhone, sessionInfo) {
    clearWaAuthFolder(id);
    const { state, saveCreds } = await useMultiFileAuthState(getWaAuthPath(id));

    const sock = makeWASocket({
        auth: state,
        logger: pino({ level: "silent" }),
        browser: ["Chrome (Linux)", "", ""],
        printQRInTerminal: false
    });

    sessionInfo.sock = sock;
    sessionInfo.connected = false;
    sessionInfo.qr = null;
    sessionInfo.errorMsg = null;

    let codeRequested = false;

    const requestCode = async () => {
        if (codeRequested || !pairingPhone || sessionInfo.connected) return;
        codeRequested = true;
        sessionInfo.status = "PAIRING_LOADING";
        log(`[WA ${id}] ${pairingPhone} için eşleştirme kodu isteniyor...`);

        try {
            const rawCode = await sock.requestPairingCode(pairingPhone);
            const code = String(rawCode || "").trim();
            if (!code) throw new Error("Boş eşleştirme kodu döndü.");
            sessionInfo.pairingCode = code;
            sessionInfo.status = "PAIRING_READY";
            sessionInfo.errorMsg = null;
            log(`[WA ${id}] Eşleştirme kodu hazır: ${code}`);
        } catch (err) {
            codeRequested = false;
            sessionInfo.status = "ERROR";
            sessionInfo.errorMsg = err.message || "Kod alınamadı.";
            log(`[WA ${id}] Eşleştirme kodu hatası: ${sessionInfo.errorMsg}`);
        }
    };

    setTimeout(requestCode, 1500);

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async (update) => {
        const { connection, lastDisconnect } = update;
        log(`[WA ${id}] Durum: ${connection || "?"} | Kod: ${sessionInfo.pairingCode || "-"}`);

        if (connection === "connecting" && !codeRequested && pairingPhone) {
            setTimeout(requestCode, 800);
        }

        if (connection === "open") {
            sessionInfo.connected = true;
            sessionInfo.pairingCode = null;
            sessionInfo.qr = null;
            sessionInfo.errorMsg = null;
            sessionInfo.status = "CONNECTED";
            log(`[WA ${id}] WhatsApp hesabı bağlandı.`);
        }

        if (connection === "close") {
            sessionInfo.connected = false;
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const errMsg = lastDisconnect?.error?.message || "bilinmiyor";
            const loggedOut = statusCode === DisconnectReason.loggedOut;

            log(`[WA ${id}] Soket kapandı (statusCode: ${statusCode || "?"}, reason: ${errMsg}, loggedOut: ${loggedOut})`);

            if (loggedOut) {
                sessionInfo.status = "LOGGED_OUT";
                sessionInfo.pairingCode = null;
                sessionInfo.errorMsg = "Oturum kapatıldı, tekrar Kod Al ile bağlan.";
                await stopWorker(id);
            } else if (sessionInfo.pairingCode && sessionInfo.status === "PAIRING_READY") {
                sessionInfo.status = "ERROR";
                sessionInfo.errorMsg = `Eşleştirme reddedildi veya zaman aşımına uğradı (kod: ${statusCode || "?"}).`;
            } else {
                sessionInfo.status = "ERROR";
                if (!sessionInfo.errorMsg) {
                    sessionInfo.errorMsg = `Bağlantı kapandı (${statusCode || "hata"}). Tekrar Kod Al dene.`;
                }
            }
        }
    });

    return sessionInfo;
}

async function ensureWaConnection(id, options = {}) {
    const { pairingPhone = "", useQr = false } = options;

    const old = waSessions.get(id);
    if (old && old.sock) {
        try { old.sock.end(new Error("Reconnect")); } catch (e) {}
    }

    const sessionInfo = {
        id,
        sock: null,
        qr: null,
        pairingCode: null,
        errorMsg: null,
        connected: false,
        status: "CONNECTING"
    };
    waSessions.set(id, sessionInfo);

    if (pairingPhone) {
        return createPairingSocket(id, pairingPhone, sessionInfo);
    }

    if (useQr) {
        clearWaAuthFolder(id);
    }

    const authPath = getWaAuthPath(id);
    const { state, saveCreds } = await useMultiFileAuthState(authPath);

    const sock = makeWASocket({
        auth: state,
        logger: pino({ level: "silent" }),
        browser: ["Chrome (Linux)", "", ""],
        printQRInTerminal: false
    });

    sessionInfo.sock = sock;
    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async (update) => {
        const { connection,
