/**
 * @import {PluginCtx, PluginType} from "../../types/types.js"
 */

import { spawn, execFile } from "node:child_process"
import { promisify } from "node:util"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import zlib from "node:zlib"
import { DatabaseSync } from "node:sqlite"
import { downloadMediaMessage, normalizeMessageContent } from "baileys"
import { araManager } from "#manager/ara-manager.js"
import { askGemini } from "#helper/services/gemini.js"
import { handleGameAnswer, getActiveSession, bindGameSocket } from "#manager/game-manager.js"
import { InteractiveMessage } from "#helper/message/interactive-message.js"
import { generateTsundereVoice } from "#helper/services/tsundere-tts.js"
import { sendAlbum } from "#helper/media/album.js"

const execFileAsync = promisify(execFile)

const LINE = "━━━━━━━━━━━━━━━━"
const BOT_LINK_PREFIX = "https://arashi.kadokun.com"
const MEDIA_DIR = path.join(process.cwd(), "temp", "ara-media")
fs.mkdirSync(MEDIA_DIR, { recursive: true })

const EXT_BY_MIME = {
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "application/pdf": ".pdf",
    "application/json": ".json",
    "text/plain": ".txt",
    "text/javascript": ".js",
    "application/javascript": ".js",
    "text/html": ".html",
    "text/css": ".css",
    "text/csv": ".csv",
    "text/markdown": ".md",
    "video/mp4": ".mp4",
    "audio/mpeg": ".mp3",
    "audio/mp4": ".m4a",
    "audio/ogg": ".ogg"
}

function cleanupOldAraMedia() {
    try {
        if (!fs.existsSync(MEDIA_DIR)) return
        const now = Date.now()
        const maxAge = 6 * 60 * 60 * 1000
        for (const f of fs.readdirSync(MEDIA_DIR)) {
            const fp = path.join(MEDIA_DIR, f)
            try {
                const st = fs.statSync(fp)
                if (now - st.mtimeMs > maxAge) fs.rmSync(fp, { force: true })
            } catch {}
        }
    } catch {}
}

function getMediaInfo(msgObj) {
    if (!msgObj?.message) return null
    const norm = normalizeMessageContent(msgObj.message) || msgObj.message
    const types = ["imageMessage", "documentMessage", "videoMessage", "audioMessage", "stickerMessage"]
    for (const t of types) {
        if (norm?.[t]) {
            return { type: t, node: norm[t], normalizedMessage: norm }
        }
    }
    return null
}

function extractMsgText(msgObj) {
    if (!msgObj) return ""
    if (msgObj.text) return stripBotHeader(msgObj.text)
    const norm = normalizeMessageContent(msgObj.message) || msgObj.message
    const raw =
        norm?.conversation ||
        norm?.extendedTextMessage?.text ||
        norm?.imageMessage?.caption ||
        norm?.videoMessage?.caption ||
        norm?.documentMessage?.caption ||
        ""
    return stripBotHeader(raw)
}

async function downloadAttachment(msgObj, sourceLabel) {
    const info = getMediaInfo(msgObj)
    if (!info) return null

    cleanupOldAraMedia()
    const { type, node, normalizedMessage } = info
    let buf = null
    try {
        buf = await downloadMediaMessage(
            { key: msgObj.key, message: normalizedMessage },
            "buffer"
        )
    } catch {
        try {
            buf = await (msgObj.download?.("buffer") ?? msgObj.fullMessage?.download?.("buffer"))
        } catch {}
    }

    if (!buf) return null
    if (!Buffer.isBuffer(buf)) {
        const chunks = []
        for await (const c of buf) chunks.push(c)
        buf = Buffer.concat(chunks)
    }
    if (!buf.length) return null

    const mime = node.mimetype || "application/octet-stream"
    const cleanMime = mime.split(";")[0].trim().toLowerCase()
    let origName = node.fileName || ""
    if (!origName) {
        const defaultExt =
            EXT_BY_MIME[cleanMime] ||
            (type === "imageMessage"
                ? ".jpg"
                : type === "stickerMessage"
                ? ".webp"
                : type === "videoMessage"
                ? ".mp4"
                : type === "audioMessage"
                ? ".ogg"
                : ".bin")
        origName = `${type.replace(/Message$/, "")}${defaultExt}`
    }
    const safeBase = origName.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(-80) || "file.bin"
    const savedPath = path.join(MEDIA_DIR, `${Date.now()}-${Math.random().toString(36).slice(2, 6)}-${safeBase}`)
    fs.mkdirSync(MEDIA_DIR, { recursive: true })
    fs.writeFileSync(savedPath, buf)

    return {
        sourceLabel,
        mediaType: type,
        mimetype: mime,
        fileName: origName,
        sizeKB: (buf.length / 1024).toFixed(1),
        savedPath,
        caption: stripBotHeader(node.caption || "")
    }
}

const AGY_BIN = fs.existsSync("/home/ubuntu/.local/bin/agy")
    ? "/home/ubuntu/.local/bin/agy"
    : "agy"

const AGY_HOME_DIR = path.join(os.homedir(), ".gemini", "antigravity-cli")
const OAUTH_TOKEN_FILE = path.join(AGY_HOME_DIR, "antigravity-oauth-token")
const AGY_ACCOUNTS_DIR = path.join(AGY_HOME_DIR, "accounts")
fs.mkdirSync(AGY_ACCOUNTS_DIR, { recursive: true })
const SETTINGS_FILE = path.join(AGY_HOME_DIR, "settings.json")
const SUMMARIES_DB_FILE = path.join(AGY_HOME_DIR, "conversation_summaries.db")
const CONVERSATIONS_DIR = path.join(AGY_HOME_DIR, "conversations")

const DATA_DIR = path.join(process.cwd(), "data")
const SESSION_FILE = path.join(DATA_DIR, "agy.json")
fs.mkdirSync(DATA_DIR, { recursive: true })

const DEFAULT_MODEL = "gemini-3.8-flash-medium"
const DEFAULT_EFFORT = "medium"
const DEFAULT_MODE = "auto"

const AVAILABLE_MODELS = [
    { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)" },
    { id: "gemini-4-hydrogen-xhigh", label: "Gemini 4 Hydrogen (XHigh)" },
    { id: "gemini-4-hydrogen-medium", label: "Gemini 4 Hydrogen (Medium)" },
    { id: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (Low)" },
    { id: "orchestrator-neon", label: "Orchestrator Neon" },
    { id: "orchestrator-carbon", label: "Orchestrator Carbon" },
    { id: "orchestrator-argon", label: "Orchestrator Argon" },
    { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
    { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)" },
    { id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)" },
    { id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)" },
    { id: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)" },
    { id: "gemini-4-carbon-medium", label: "Gemini 4 Carbon (Medium)" },
    { id: "gemini-4-carbon-low", label: "Gemini 4 Carbon (Low)" },
    { id: "gemini-4-argon-high", label: "Gemini 4 Argon (High)" },
    { id: "gemini-4-argon-medium", label: "Gemini 4 Argon (Medium)" },
    { id: "gemini-4-argon-low", label: "Gemini 4 Argon (Low)" },
    { id: "gemini-3.8-flash-high", label: "Gemini 3.8 Flash (High)" },
    { id: "gemini-3.8-flash-medium", label: "Gemini 3.8 Flash (Medium)" },
    { id: "gemini-3.8-flash-low", label: "Gemini 3.8 Flash (Low)" },
    { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6 (Thinking)" },
    { id: "claude-opus-4-6-thinking", label: "Claude Opus 4.6 (Thinking)" },
    { id: "gpt-oss-120b-medium", label: "GPT-OSS 120B (Medium)" }
]

const LEGACY_MODEL_MAP = {
    "claude-sonnet-5-5-medium": "claude-sonnet-4-6",
    "claude-sonnet-5-5-high": "claude-sonnet-4-6",
    "claude-sonnet-5-5-low": "claude-sonnet-4-6",
    "claude-sonnet-4-6": "claude-sonnet-4-6",
    "claude-opus-5-5-medium": "claude-opus-4-6-thinking",
    "claude-opus-5-5-high": "claude-opus-4-6-thinking",
    "claude-opus-5-5-low": "claude-opus-4-6-thinking",
    "claude-opus-4-6": "claude-opus-4-6-thinking",
    "orchestrator": "orchestrator-neon",
    "gemini-pro-orchestrator": "orchestrator-neon",
    "gemini-pro-orchestrator-neon": "orchestrator-neon",
    "gemini-pro-orchestrator-argon": "orchestrator-argon",
    "neon": "gemini-4-neon-medium",
    "carbon": "gemini-4-carbon-medium",
    "argon": "gemini-4-argon-medium",
    "hydrogen": "gemini-4-hydrogen-medium",
    "flash": "gemini-3.8-flash-medium"
}

const VALID_EFFORTS = ["low", "medium", "high", "xhigh", "max"]
const VALID_MODES = ["auto", "accept-edits", "plan"]

function getAgyEnv(extra = {}) {
    return {
        ...process.env,
        SSH_CONNECTION: process.env.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 22",
        ...extra
    }
}

// Store sesi per user di data/agy.json (seperti data/gemini.json)
let store = {}
try {
    store = JSON.parse(fs.readFileSync(SESSION_FILE, "utf8"))
} catch {
    store = {}
}
const saveStore = () => {
    try {
        fs.mkdirSync(DATA_DIR, { recursive: true })
        fs.writeFileSync(SESSION_FILE, JSON.stringify(store, null, 2))
    } catch (e) {
        console.error("[ara/agy] gagal simpan sesi:", e)
    }
}

function resolveModelInfo(modelIdOrLabel) {
    const raw = String(modelIdOrLabel || "").trim()
    if (!raw) return AVAILABLE_MODELS.find(m => m.id === DEFAULT_MODEL) || AVAILABLE_MODELS[0]
    const mapped = LEGACY_MODEL_MAP[raw.toLowerCase()] || raw
    const qLower = mapped.toLowerCase()
    return (
        AVAILABLE_MODELS.find(
            mod => mod.id.toLowerCase() === qLower || mod.label.toLowerCase() === qLower
        ) ||
        AVAILABLE_MODELS.find(
            mod => mod.id.toLowerCase().includes(qLower) || mod.label.toLowerCase().includes(qLower)
        ) ||
        null
    )
}

function syncModelToSettings(modelId) {
    try {
        const info = resolveModelInfo(modelId) || AVAILABLE_MODELS.find(m => m.id === DEFAULT_MODEL) || AVAILABLE_MODELS[0]
        const settings = getSettings()
        if (settings.model !== info.label) {
            settings.model = info.label
            saveSettings(settings)
        }
    } catch (e) {
        console.error("[ara/agy] gagal sinkronisasi model ke settings.json:", e)
    }
}

function setActiveModelEverywhere(modelId) {
    const info = resolveModelInfo(modelId) || AVAILABLE_MODELS.find(m => m.id === DEFAULT_MODEL) || AVAILABLE_MODELS[0]
    store.__activeModel = info.id
    for (const [k, v] of Object.entries(store)) {
        if (!k.startsWith("__") && v && typeof v === "object") {
            v.model = info.id
        }
    }
    saveStore()
    syncModelToSettings(info.id)
    return info
}

function getUserState(user) {
    const fallbackModel = store.__activeModel || DEFAULT_MODEL
    if (!store[user] || typeof store[user] !== "object") {
        store[user] = {
            conversationId: "",
            model: fallbackModel,
            effort: DEFAULT_EFFORT,
            mode: DEFAULT_MODE,
            initializedConversations: {}
        }
    }
    if (store[user].model && LEGACY_MODEL_MAP[store[user].model]) {
        store[user].model = LEGACY_MODEL_MAP[store[user].model]
        saveStore()
    }
    if (!store[user].model) {
        store[user].model = fallbackModel
        saveStore()
    }
    if (!store[user].effort) store[user].effort = DEFAULT_EFFORT
    if (!store[user].mode) store[user].mode = DEFAULT_MODE
    if (!store[user].responseMode) store[user].responseMode = "teks"
    if (!store[user].initializedConversations) store[user].initializedConversations = {}
    return store[user]
}

// Melacak message ID yang dikirim oleh Ara supaya reply tanpa command otomatis nyambung (persist lintas reload)
const araMessageIds = (globalThis.__araMessageIds ??= new Set())
function trackMsgId(id) {
    if (!id) return
    araMessageIds.add(id)
    if (araMessageIds.size > 500) {
        const first = araMessageIds.values().next().value
        araMessageIds.delete(first)
    }
}

export function isAraMessage(id) {
    return Boolean(id && araMessageIds.has(id))
}

async function sendAraRep(m, text) {
    const sent = await m.reply(String(text))
    const msgId = typeof sent === "string" ? sent : (sent?.key?.id || sent)
    trackMsgId(msgId)
    return msgId
}

const pfpThumbCache = (globalThis.__araPfpThumbCache ??= new Map())
const PFP_CACHE_TTL = 10 * 60 * 1000
const FALLBACK_THUMBNAIL = Buffer.from(
    "/9j/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAEsASwDASIAAhEBAxEB/8QAGgABAAMBAQEAAAAAAAAAAAAAAAMEBQIBB//EAC0QAQACAQIFAgYCAgMAAAAAAAABAgMEERIhMUFRInETMkJSYYEUkSOhMzRD/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAEC/8QAFhEBAQEAAAAAAAAAAAAAAAAAABEB/9oADAMBAAIRAxEAPwD7MA0wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAOq0tedqxMylwaa2Wd55VaFMdcddqxslXMU8ehmed7bfiE9dJijrXf3TiVYjjBij6IJ0+KetISAqtbRY7dN6q2TSZKc49UfhpBUjGGlm01csbxyt5Z96Wx24bRzVI5AVAAAAAAAAAAAAAAAAAAAAAABNp8Hxb8/ljqiiJmYiO7VxY4xY4rH7TVx1ERWIiI2iHoI0AAAAAAIs+GM1Nu8dJSgMe1ZraYnrDxd1uLpkj2lSaZABAAAAAAAAAAAAAAAAAAAAAFjR04s2/wBvNoqmhr6LW/Oy2mtYAIoAAAAAAADnJXjx2r5hkzG0zHhsMrUV4c9oXE1GArIAAAAAAAAAAAAAAAAAAAAADQ0X/BPusquhn/HMflaZawAFAAAAAAAAGbq/+zb9NJl6meLUWlcTUQCsgAAAAAAAAAAAAAAAAAAAAALOivw5Zr5hoMilppeLR2atLRekWjpKa1joBFAAAAAAAAeWtw1m09oZFp4rTPmV7WZeGnBHWVBcZ0AVAAAAAAAAAAAAAAAAAAAAAABa0mfgngtPpnoqgrZFLT6rbamSeXaV2JiY3hloAAAAAAc5LxjpNrPMmWuKu9p/TOzZrZrbzyjtAm65yZJyXm0uAaZAAAAAAAAAAAAAAAAAAAAAAAAAAEuLUXxdJ3jxKIBoY9Zjt83plPGSlulo/tkETMdEi1s7x5ebxHeGTx3+6f7ecVp62n+yLWpbPjp1tH6V8mt7Y4/cqQRK6te153tO8uQVAAAAAAAAAAAAAAAAAAAAAAAAAAAAAd1w5L/LSZTV0WWeu0CqwuxofN5dRoafdMpSKA0P4WP8n8LH5kpGeL06Gva8x+nFtDP0239ykVBPbSZa9t/ZDatqz6omPdR4AIAAAAAAAAAAAAAAAAAAAAAAPa1m07RG8p8Oltk525VXseKmONqxslWKePRWnnedo8LVNPjx9K8/KURYbbACgAAAAADyaxbrES9AV8mjx2+X0z+FTJpsmPntvHmGmFSMYaWXS0yc49NlDJivittaP2qRwAqAAAAAAAAAAAAAAAERvO0AREzO0dV7T6WK7WyRvPaPDrTaeMccdvmn/SylazABFAAAAAAAAAAAAAAHN6VvXhtG8OgGbn082pc1jnVA2JiLRtMbwztRp5xW3j5Z/0tZ3EACoAAAAAAAAAAAALmkwf+lo9kGDF8XLEdu7TiIiIiOkJq5j0BGgAAAAAAAAAAAAAAAAAB5asXrNZjlL0BlZsU4sk17dkbT1OL4uOfMc4ZnRWdAFQAAAAAAAAAB3iy2xX4qtLDmrmrvHXvDKdUvaluKs7Si5rXFbBq63ja/KyyjQAAAAAAAAAAAAAAAAAAPLXrSu9p2hQz6ub71pyr5CpdRq4rvSnOe8qM853BpkAEAAAAAAAAAAAAFjDqr4+U+qquCtXHmplj0zz8JGNEzE7xKzj1l6creqEi1oCHHqcd++0+JTb7ooAAAAAAAAAAPLXrWN7TEK2TW0ryrHFILUztHNWy6ulOVfVKnkz5MnWeXiEaxmu8mW+Sd7T+nAKgAAAAAAAAAAAAAAAAAAAA7plvT5bTDgBarrbx80RKWuupPWswoCRa041WGfr2dRnxT0vDKCFa3xafdB8XH90MkIVqTqMUdbw5tq8UdJ39maEKu210fTSf2hvq8tuk8PsgAr21rWneZmXgKgAAAAAAAAAAAD/9k=",
    "base64"
)

async function getThumb(sock, jid) {
    const cached = pfpThumbCache.get(jid)
    if (cached && Date.now() - cached.time < PFP_CACHE_TTL) return cached.buffer
    try {
        const url = await sock.profilePictureUrl(jid, "preview")
        const res = await fetch(url)
        if (!res.ok) throw new Error(`http ${res.status}`)
        const buffer = Buffer.from(await res.arrayBuffer())
        pfpThumbCache.set(jid, { buffer, time: Date.now() })
        return buffer
    } catch {
        pfpThumbCache.set(jid, { buffer: null, time: Date.now() })
        return null
    }
}

async function editAraRep(ctx, msgId, text) {
    const { sock, jid, m } = ctx
    const id = typeof msgId === "object" ? (msgId?.key?.id || msgId?.id) : String(msgId || "")
    if (!id) return await sendAraRep(m, text)

    trackMsgId(id)
    try {
        const sent = await sock.sendMessage(jid, {
            text: String(text),
            edit: {
                remoteJid: jid,
                fromMe: true,
                id
            }
        })
        trackMsgId(sent?.key?.id || id)
        return id
    } catch (e) {
        console.error("[ara/agy] gagal edit pesan, fallback kirim baru:", e)
        return await sendAraRep(m, text)
    }
}

function formatToolStatus(su) {
    const rawTool = su?.tool_name || su?.tool_info?.name || "tool"
    const params = su?.tool_info?.parameters || {}
    const oneLine = (s, max = 80) => {
        const clean = String(s || "").replace(/\s+/g, " ").trim()
        if (!clean) return "..."
        return clean.length > max ? clean.slice(0, max) + "..." : clean
    }

    if (rawTool === "run_command" || rawTool === "send_command_input" || rawTool === "command_status") {
        const cmd = oneLine(params.CommandLine || params.toolSummary || params.Input || "...")
        return `> aku gi bash ini nih: \`${cmd}\``
    }
    if (rawTool === "view_file" || rawTool === "read_file") {
        const p = params.Path || params.FilePath || params.file_path || ""
        const target = oneLine(p ? path.basename(p) || p : "...")
        return `> bentarr ara lagii baca: \`${target}\``
    }
    if (rawTool === "edit_file" || rawTool === "replace_file_content" || rawTool === "multi_replace_file_content" || rawTool === "sed_file") {
        const p = params.Path || params.TargetFile || params.file_path || ""
        const target = oneLine(p ? path.basename(p) || p : "...")
        return `> bentarr ara lagii edit file: \`${target}\``
    }
    if (rawTool === "write_to_file" || rawTool === "write_file" || rawTool === "create_file") {
        const p = params.Path || params.TargetFile || params.file_path || ""
        const target = oneLine(p ? path.basename(p) || p : "...")
        return `> bentarr ara lagii bikin file: \`${target}\``
    }
    if (rawTool === "grep_search") {
        const q = oneLine(params.Query || params.query || "...")
        return `> bentarr ara lagii cari teks: \`${q}\``
    }
    if (rawTool === "find_by_name" || rawTool === "list_dir") {
        const q = oneLine(params.Pattern || params.DirectoryPath || params.Path || "...")
        return `> bentarr ara lagii cari file: \`${q}\``
    }
    if (rawTool === "search_web" || rawTool === "read_url_content") {
        const q = oneLine(params.query || params.Url || params.url || "...")
        return `> bentarr ara lagii search: \`${q}\``
    }
    const firstVal = Object.values(params).find(v => typeof v === "string" && v.trim()) || "..."
    const val = oneLine(firstVal)
    return `> bentarr ara lagii proses: \`${rawTool} ${val}\``
}

// Melacak proses agy yang sedang berjalan per user & proses login OAuth
const runningProcesses = new Map()
let pendingLogin = null

const cleanName = n => String(n || "").replace(/[^\w\-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40)

// Format Markdown ke format WhatsApp dengan menjaga blok kode ```...```
function fmtSegment(t) {
    return String(t)
        .replace(/^\s*https?:\/\/(?:[\w-]+\.)?googleusercontent\.com\/\S*\s*$/gim, "")
        .replace(/https?:\/\/(?:[\w-]+\.)?googleusercontent\.com\/\S*/gi, "")
        .replace(/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/gm, LINE)
        .replace(/^#{1,6}\s*(.+)$/gm, (_, h) => `*${h.replace(/\*/g, "").trim()}*`)
        .replace(/^( {4,}|\t+)[*-]\s+/gm, "    ◦ ")
        .replace(/^\s{0,3}[*-]\s+/gm, "• ")
        .replace(/\*\*(.+?)\*\*/g, "*$1*")
        .replace(/\[([^\]]+)\]\(file:\/\/[^)]+\)/g, "`$1`")
        .replace(/\[([^\]]+)\]\(conversation:\/\/[^)]+\)/g, "`$1`")
        .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, "$1 ($2)")
        .replace(/[ \t]+$/gm, "")
}

function fmt(text) {
    const raw = String(text || "")
    const parts = raw.split(/(```[\s\S]*?```)/g)
    return parts
        .map(part => (part.startsWith("```") && part.endsWith("```") ? part : fmtSegment(part)))
        .join("")
        .replace(/\n{3,}/g, "\n\n")
        .trim()
}

function stripBotHeader(text) {
    if (!text) return ""
    return String(text)
        .replace(/^https?:\/\/arashi\.kadokun\.com\s*/i, "")
        .trim()
}

function sanitizeAccountFilename(email) {
    return String(email || "unknown")
        .toLowerCase()
        .replace(/[^a-z0-9._@-]/g, "_") + ".json"
}

function parseTokenFile(filePath) {
    try {
        if (!fs.existsSync(filePath)) return null
        const raw = JSON.parse(fs.readFileSync(filePath, "utf8"))
        const expiryStr = raw?.token?.expiry
        const expiryDate = expiryStr ? new Date(expiryStr) : null
        const expiryMs = expiryDate ? expiryDate.getTime() : 0
        const isExpired = expiryDate ? expiryMs <= Date.now() : false
        return {
            email: raw?.id_token_email || "-",
            authMethod: raw?.auth_method || "consumer",
            expiry: expiryDate ? expiryDate.toLocaleString("id-ID", { timeZone: "Asia/Makassar" }) + " WITA" : "-",
            expiryMs,
            isExpired,
            hasRefreshToken: Boolean(raw?.token?.refresh_token),
            loggedIn: Boolean(raw?.token?.access_token || raw?.token?.refresh_token)
        }
    } catch {
        return null
    }
}

function saveAccountToVault(tokenFilePath, email) {
    try {
        if (!fs.existsSync(tokenFilePath)) return false
        fs.mkdirSync(AGY_ACCOUNTS_DIR, { recursive: true })
        const raw = JSON.parse(fs.readFileSync(tokenFilePath, "utf8"))
        const targetEmail = email || raw?.id_token_email || "account"
        if (!targetEmail || targetEmail === "-") return false
        const filename = sanitizeAccountFilename(targetEmail)
        const destPath = path.join(AGY_ACCOUNTS_DIR, filename)
        const existing = parseTokenFile(destPath)
        const incoming = parseTokenFile(tokenFilePath)
        if (existing && incoming && existing.expiryMs > incoming.expiryMs) {
            return true
        }
        fs.writeFileSync(destPath, JSON.stringify(raw, null, 2), { mode: 0o600 })
        return true
    } catch (e) {
        console.error("[agy accounts] failed to save account to vault:", e)
        return false
    }
}

function ensureActiveAccountToken() {
    try {
        fs.mkdirSync(AGY_ACCOUNTS_DIR, { recursive: true })
        const currentInfo = parseTokenFile(OAUTH_TOKEN_FILE)
        const currentEmail = (currentInfo?.loggedIn && currentInfo.email !== "-") ? currentInfo.email : ""

        // Simpan token aktif saat ini ke vault (jika baru atau expiry lebih baru)
        if (currentEmail) {
            saveAccountToVault(OAUTH_TOKEN_FILE, currentEmail)
        }

        const desiredEmail = String(store.__activeAccountEmail || "").trim()
        if (desiredEmail && desiredEmail.toLowerCase() !== currentEmail.toLowerCase()) {
            const desiredVaultFile = path.join(AGY_ACCOUNTS_DIR, sanitizeAccountFilename(desiredEmail))
            if (fs.existsSync(desiredVaultFile)) {
                fs.mkdirSync(AGY_HOME_DIR, { recursive: true })
                fs.copyFileSync(desiredVaultFile, OAUTH_TOKEN_FILE)
                try {
                    fs.chmodSync(OAUTH_TOKEN_FILE, 0o600)
                } catch {}
            }
        } else if (!desiredEmail && currentEmail) {
            store.__activeAccountEmail = currentEmail
            saveStore()
        }
    } catch (e) {
        console.error("[agy accounts] ensureActiveAccountToken error:", e)
    }
}

function getAccountInfo() {
    ensureActiveAccountToken()
    try {
        if (!fs.existsSync(OAUTH_TOKEN_FILE)) {
            return { loggedIn: false }
        }
        const info = parseTokenFile(OAUTH_TOKEN_FILE)
        if (!info) return { loggedIn: false }
        return info
    } catch (e) {
        return { loggedIn: false, error: e.message }
    }
}

function getConnectedAccounts() {
    fs.mkdirSync(AGY_ACCOUNTS_DIR, { recursive: true })
    const activeInfo = getAccountInfo()
    const activeEmail = activeInfo.email || ""

    const files = fs.readdirSync(AGY_ACCOUNTS_DIR).filter(f => f.endsWith(".json"))
    const accounts = []

    for (const f of files) {
        const fullPath = path.join(AGY_ACCOUNTS_DIR, f)
        const info = parseTokenFile(fullPath)
        if (!info || !info.email || info.email === "-") continue
        const isActive = activeInfo.loggedIn && activeEmail.toLowerCase() === info.email.toLowerCase()
        accounts.push({
            filename: f,
            email: info.email,
            authMethod: info.authMethod,
            expiry: info.expiry,
            isExpired: info.isExpired,
            hasRefreshToken: info.hasRefreshToken,
            isActive
        })
    }

    // Urutkan konsisten berdasarkan email agar nomor indeks tidak berubah-ubah saat switch
    accounts.sort((a, b) => a.email.localeCompare(b.email))

    return accounts.map((acc, idx) => ({ ...acc, index: idx + 1 }))
}

function killActiveAgyProcesses() {
    for (const [u, proc] of runningProcesses.entries()) {
        try {
            proc.emit("cancel_by_user")
            proc.kill("SIGKILL")
        } catch {}
        runningProcesses.delete(u)
    }
}

function switchAccount(query) {
    const accounts = getConnectedAccounts()
    if (!accounts.length) {
        return { ok: false, message: "Belum ada akun Antigravity yang tersimpan di brankas." }
    }

    const cleanQ = String(query || "").trim().toLowerCase()
    let target = null

    // By index: "1", "2", etc.
    const num = parseInt(cleanQ, 10)
    if (!isNaN(num) && String(num) === cleanQ && num >= 1 && num <= accounts.length) {
        target = accounts[num - 1]
    } else {
        // Exact email match first, then partial match
        target =
            accounts.find(a => a.email.toLowerCase() === cleanQ) ||
            accounts.find(a => a.email.toLowerCase().includes(cleanQ))
    }

    if (!target) {
        return { ok: false, message: `Akun "${query}" tidak ditemukan di daftar akun.` }
    }

    const srcFile = path.join(AGY_ACCOUNTS_DIR, target.filename)
    if (!fs.existsSync(srcFile)) {
        return { ok: false, message: `File token akun ${target.email} tidak ditemukan.` }
    }

    try {
        // Simpan token aktif lama ke brankas sebelum ditimpa
        const currentInfo = parseTokenFile(OAUTH_TOKEN_FILE)
        if (currentInfo?.loggedIn && currentInfo.email && currentInfo.email !== "-") {
            saveAccountToVault(OAUTH_TOKEN_FILE, currentInfo.email)
        }

        // Hentikan proses agy yang sedang berjalan agar tidak menimpa balik token lama
        killActiveAgyProcesses()

        store.__activeAccountEmail = target.email
        saveStore()

        fs.mkdirSync(AGY_HOME_DIR, { recursive: true })
        fs.copyFileSync(srcFile, OAUTH_TOKEN_FILE)
        fs.chmodSync(OAUTH_TOKEN_FILE, 0o600)

        const updatedTarget = parseTokenFile(OAUTH_TOKEN_FILE) || target
        return {
            ok: true,
            alreadyActive: Boolean(target.isActive),
            target: {
                ...target,
                expiry: updatedTarget.expiry || target.expiry,
                authMethod: updatedTarget.authMethod || target.authMethod,
                isActive: true
            }
        }
    } catch (e) {
        return { ok: false, message: `Gagal beralih akun: ${e.message}` }
    }
}

function removeAccountFromVault(query) {
    const accounts = getConnectedAccounts()
    if (!accounts.length) {
        return { ok: false, message: "Belum ada akun Antigravity yang tersimpan." }
    }

    const cleanQ = String(query || "").trim().toLowerCase()
    let target = null

    const num = parseInt(cleanQ, 10)
    if (!isNaN(num) && String(num) === cleanQ && num >= 1 && num <= accounts.length) {
        target = accounts[num - 1]
    } else {
        target =
            accounts.find(a => a.email.toLowerCase() === cleanQ) ||
            accounts.find(a => a.email.toLowerCase().includes(cleanQ))
    }

    if (!target) {
        return { ok: false, message: `Akun "${query}" tidak ditemukan di daftar akun.` }
    }

    const filePath = path.join(AGY_ACCOUNTS_DIR, target.filename)
    try {
        if (fs.existsSync(filePath)) {
            fs.rmSync(filePath, { force: true })
        }
        if (target.isActive) {
            store.__activeAccountEmail = ""
            saveStore()
            fs.rmSync(OAUTH_TOKEN_FILE, { force: true })
            const remaining = getConnectedAccounts()
            if (remaining.length > 0) {
                switchAccount(remaining[0].email)
            }
        }
        return { ok: true, target }
    } catch (e) {
        return { ok: false, message: `Gagal menghapus akun: ${e.message}` }
    }
}

function getSettings() {
    try {
        if (!fs.existsSync(SETTINGS_FILE)) return {}
        return JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8"))
    } catch {
        return {}
    }
}

function saveSettings(settings) {
    fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true })
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2))
}

function getRecentConversations(limit = 10) {
    try {
        if (!fs.existsSync(SUMMARIES_DB_FILE)) return []
        const db = new DatabaseSync(SUMMARIES_DB_FILE, { open: true, readOnly: true })
        const rows = db.prepare(`
            SELECT conversation_id, title, step_count, last_modified_time, status
            FROM conversation_summaries
            WHERE parent_conversation_id = ''
            ORDER BY last_modified_time DESC
            LIMIT ?
        `).all(limit)
        db.close()
        return rows
    } catch (e) {
        console.error("[ara/agy] gagal baca conversation_summaries.db:", e)
        return []
    }
}

function getConversationSummary(conversationId) {
    if (!conversationId) return null
    try {
        if (!fs.existsSync(SUMMARIES_DB_FILE)) return null
        const db = new DatabaseSync(SUMMARIES_DB_FILE, { open: true, readOnly: true })
        const row = db.prepare(`
            SELECT conversation_id, title, step_count, last_modified_time, status
            FROM conversation_summaries
            WHERE conversation_id = ?
        `).get(conversationId)
        db.close()
        return row || null
    } catch {
        return null
    }
}

function extractAuthCode(input) {
    const trimmed = String(input || "").trim()
    if (!trimmed) return ""
    if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
        try {
            const u = new URL(trimmed)
            const code = u.searchParams.get("code")
            if (code) return code.trim()
        } catch {}
    }
    const matchCodeParam = trimmed.match(/[?&]code=([^&\s]+)/)
    if (matchCodeParam) {
        try {
            return decodeURIComponent(matchCodeParam[1]).trim()
        } catch {
            return matchCodeParam[1].trim()
        }
    }
    return trimmed
}

function cleanupPendingLogin() {
    if (!pendingLogin) return
    const current = pendingLogin
    pendingLogin = null
    if (current.timer) clearTimeout(current.timer)
    try {
        if (current.proc && !current.proc.killed) {
            current.proc.kill("SIGKILL")
        }
    } catch {}
    try {
        if (current.stagingDir && fs.existsSync(current.stagingDir)) {
            fs.rmSync(current.stagingDir, { recursive: true, force: true })
        }
    } catch {}
}

async function startOAuthLoginFlow(ctx) {
    const { m, sock, jid } = ctx
    cleanupPendingLogin()

    const stagingDir = path.join(process.cwd(), "temp", `agy-login-${Date.now()}`)
    const stagingAgyDir = path.join(stagingDir, ".gemini", "antigravity-cli")
    fs.mkdirSync(stagingAgyDir, { recursive: true })

    for (const fname of ["settings.json", "jetski_state.pbtxt", "installation_id"]) {
        const src = path.join(AGY_HOME_DIR, fname)
        const dest = path.join(stagingAgyDir, fname)
        if (fs.existsSync(src)) {
            try {
                fs.copyFileSync(src, dest)
            } catch {}
        }
    }

    const tokenPath = path.join(stagingAgyDir, "antigravity-oauth-token")
    const logPath = path.join(stagingDir, "auth.log")

    return new Promise((resolve) => {
        const cmd = `${AGY_BIN} -p hi --log-file ${logPath}`
        const proc = spawn("script", ["-qfc", cmd, "/dev/null"], {
            cwd: process.cwd(),
            env: {
                ...process.env,
                HOME: stagingDir
            },
            stdio: ["pipe", "pipe", "pipe"]
        })

        let buffer = ""
        let resolvedUrl = false

        const timer = setTimeout(async () => {
            if (!resolvedUrl) {
                resolvedUrl = true
                cleanupPendingLogin()
                resolve({ ok: false, error: "Timeout saat meminta link login dari Antigravity CLI." })
            } else {
                if (pendingLogin?.loginMsgId && pendingLogin?.sock && pendingLogin?.jid) {
                    try {
                        await pendingLogin.sock.sendMessage(pendingLogin.jid, {
                            delete: {
                                remoteJid: pendingLogin.jid,
                                fromMe: true,
                                id: pendingLogin.loginMsgId
                            }
                        })
                    } catch (e) {
                        console.error("[ara login] gagal hapus pesan link login kedaluwarsa:", e.message)
                    }
                }
                cleanupPendingLogin()
            }
        }, 65000)

        const onData = (chunk) => {
            buffer += chunk.toString("utf8")
            const clean = buffer.replace(/\r/g, "")
            const isReady = clean.includes("Waiting for authentication") || clean.includes("paste the authorization code")
            const urlMatch = clean.match(/https:\/\/accounts\.google\.com\/o\/oauth2\/auth[^\s\r\n]+/)
            if (!resolvedUrl && urlMatch && isReady) {
                resolvedUrl = true
                const loginUrl = urlMatch[0].trim()
                pendingLogin = {
                    proc,
                    stagingDir,
                    tokenPath,
                    logPath,
                    timer,
                    sock,
                    jid,
                    loginMsgId: null,
                    getOutput: () => buffer
                }
                resolve({ ok: true, url: loginUrl })
            }
        }

        proc.stdout.on("data", onData)
        proc.stderr.on("data", onData)

        proc.on("exit", () => {
            if (!resolvedUrl) {
                resolvedUrl = true
                cleanupPendingLogin()
                resolve({ ok: false, error: `Proses login berhenti sebelum link keluar.\nOutput: ${buffer.slice(0, 300)}` })
            }
        })
    })
}

async function submitOAuthCode(rawInput) {
    if (!pendingLogin) {
        return {
            ok: false,
            message: "❌ Tidak ada sesi login yang sedang menunggu kode. Ketik *ara login* terlebih dahulu untuk meminta link login baru."
        }
    }

    const code = extractAuthCode(rawInput)
    if (!code) {
        return {
            ok: false,
            message: "❌ Kode otorisasi kosong. Kirimkan kode atau URL callback dari halaman login Google."
        }
    }

    const current = pendingLogin
    try {
        current.proc.stdin.write(`${code}\r\n`)
    } catch (e) {
        cleanupPendingLogin()
        return {
            ok: false,
            message: `❌ Gagal mengirim kode ke proses login: ${e.message}. Silakan ulangi *ara login*.`
        }
    }

    const start = Date.now()
    while (Date.now() - start < 20000) {
        await new Promise(r => setTimeout(r, 400))

        if (fs.existsSync(current.tokenPath)) {
            try {
                const rawToken = fs.readFileSync(current.tokenPath, "utf8")
                const parsed = JSON.parse(rawToken)
                if (parsed?.token?.access_token || parsed?.token?.refresh_token) {
                    fs.mkdirSync(AGY_HOME_DIR, { recursive: true })
                    fs.copyFileSync(current.tokenPath, OAUTH_TOKEN_FILE)
                    try {
                        fs.chmodSync(OAUTH_TOKEN_FILE, 0o600)
                    } catch {}
                    if (current.loginMsgId && current.sock && current.jid) {
                        try {
                            await current.sock.sendMessage(current.jid, {
                                delete: {
                                    remoteJid: current.jid,
                                    fromMe: true,
                                    id: current.loginMsgId
                                }
                            })
                        } catch (e) {
                            console.error("[ara login] gagal auto-delete pesan link login sukses:", e.message)
                        }
                    }
                    cleanupPendingLogin()
                    const parsedInfo = parseTokenFile(OAUTH_TOKEN_FILE)
                    if (parsedInfo?.email && parsedInfo.email !== "-") {
                        store.__activeAccountEmail = parsedInfo.email
                        saveStore()
                        saveAccountToVault(OAUTH_TOKEN_FILE, parsedInfo.email)
                    }
                    const info = getAccountInfo()
                    return {
                        ok: true,
                        message:
                            `✅ *LOGIN ANTIGRAVITY BERHASIL*\n${LINE}\n` +
                            `• Email  : ${info.email}\n` +
                            `• Metode : ${info.authMethod}\n` +
                            `• Expiry : ${info.expiry}`
                    }
                }
            } catch {}
        }

        const out = current.getOutput()
        if (out.includes("Error: authentication failed:") || out.includes("invalid_grant") || out.includes("Malformed auth code")) {
            const errLine = out.split(/\r?\n/).find(l => l.includes("Error: authentication failed:")) || "Kode otorisasi tidak valid atau sudah kedaluwarsa."
            cleanupPendingLogin()
            return {
                ok: false,
                message: `❌ *LOGIN GAGAL*\n${LINE}\n${errLine.trim()}\n\nKetik *ara login* untuk membuat link baru.`
            }
        }
    }

    // Cek apakah ada pesan ineligible / validation_url di log
    let extraInfo = ""
    try {
        if (fs.existsSync(current.logPath)) {
            const logText = fs.readFileSync(current.logPath, "utf8")
            const valMatch = logText.match(/"validation_url":\s*"([^"]+)"/)
            if (valMatch) {
                extraInfo = `\n\n⚠️ Akun membutuhkan verifikasi akses:\n${valMatch[1]}`
            }
        }
    } catch {}

    cleanupPendingLogin()
    return {
        ok: false,
        message: `❌ *LOGIN TIMEOUT / GAGAL*\n${LINE}\nToken tidak terbentuk dalam batas waktu.${extraInfo}\n\nKetik *ara login* untuk mencoba lagi.`
    }
}

async function fetchAgyQuota() {
    ensureActiveAccountToken()
    try {
        const { stdout } = await execFileAsync(AGY_BIN, ["-p", "/quota"], {
            timeout: 15000,
            env: getAgyEnv()
        })
        ensureActiveAccountToken()
        const lines = stdout
            .split("\n")
            .map((l) => l.trim())
            .filter((l) => l && !l.toLowerCase().startsWith("quota:"))

        if (!lines.length) return null

        return lines.map((line) => {
            const parts = line.split("\t").map((p) => p.trim())
            return {
                category: parts[0] || "-",
                limitType: parts[1] || "-",
                remaining: parts[2] || "0%",
                resetTime: parts[3] || null
            }
        })
    } catch {
        return null
    }
}

function makeQuotaBar(percentStr) {
    const v = parseInt(percentStr, 10) || 0
    const filled = Math.min(10, Math.max(0, Math.round((v / 100) * 10)))
    return "█".repeat(filled) + "░".repeat(10 - filled)
}

function formatWibDate(isoStr) {
    if (!isoStr) return "-"
    try {
        const d = new Date(isoStr)
        return (
            d.toLocaleString("id-ID", {
                timeZone: "Asia/Jakarta",
                day: "2-digit",
                month: "2-digit",
                year: "numeric",
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit",
                hour12: false
            }) + " WIB"
        )
    } catch {
        return isoStr
    }
}

function getAgentStatus(user) {
    const activeProc = runningProcesses.get(user)
    if (activeProc && !activeProc.killed) {
        const elapsedSec = Math.floor((Date.now() - (activeProc.startedAt || Date.now())) / 1000)
        const preview = activeProc.promptPreview ? ` ("${activeProc.promptPreview}")` : ""
        return `⚡ Working (${elapsedSec}s)${preview}`
    }
    return "🟢 Free (Siap Menerima Perintah)"
}

function buildMenu(user) {
    const state = getUserState(user)
    const acc = getAccountInfo()
    const summary = getConversationSummary(state.conversationId)
    const activeSessionLabel = state.conversationId
        ? `${state.conversationId.slice(0, 8)}... (${summary?.title || "Sesi Aktif"})`
        : "Baru (belum ada sesi)"

    return (
        `ARASHI (ANTIGRAVITY AGENT)\n${LINE}\n` +
        `• Status : ${getAgentStatus(user)}\n` +
        `• Akun   : ${acc.loggedIn ? `${acc.email} ✅` : "Belum Login ❌"}\n` +
        `• Model  : ${state.model}\n` +
        `• Effort : ${state.effort} | Mode: ${state.mode}\n` +
        `• Sesi   : ${activeSessionLabel}\n` +
        `${LINE}\n` +
        `*PERCAKAPAN & SESI*\n` +
        `• ara <perintah>     suruh / tanya Ara\n` +
        `• (reply pesan bot)  lanjut perintah tanpa ketik ara\n` +
        `• ara reset          hapus sesi, mulai baru\n` +
        `• ara clean          bersihkan file sampah/cache/temp/logs biar ga delay\n` +
        `• ara -e [nama]      export sesi jadi file\n` +
        `• ara -r [id/nomor]  import file sesi / pindah sesi\n` +
        `• ara sesi           lihat daftar sesi percakapan\n` +
        `• ara stop           hentikan proses yang berjalan\n\n` +
        `*AKUN & TOOLS AGY*\n` +
        `• ara akun           cek detail akun & brankas akun\n` +
        `• ara switch <no/em> beralih ke akun lain di brankas\n` +
        `• ara delakun <no/em> hapus akun dari brankas\n` +
        `• ara kuota          cek sisa kuota model & limit real-time\n` +
        `• ara login          minta link login Google OAuth\n` +
        `• ara code <kode>    masukkan kode/URL hasil login\n` +
        `• ara logout         keluar dari akun saat ini\n` +
        `• ara model [nama]   lihat / ganti model AI\n` +
        `• ara respon [mode]  atur respon (vn|teks|both)\n` +
        `• ara effort [level] atur effort (low..max)\n` +
        `• ara mode [mode]    atur mode (auto|accept-edits|plan)\n` +
        `• ara remote [...]   kelola remote-control daemon\n` +
        `• ara mcp [...]      kelola MCP server\n` +
        `• ara plugin [...]   kelola plugin AGY\n` +
        `• ara workspace      kelola trusted workspace`
    )
}

async function sendAgyMenu(ctx) {
    const { m, sock, jid, prefix } = ctx
    const user = m.sender || m.key?.participant || jid
    const state = getUserState(user)
    const acc = getAccountInfo()
    const summary = getConversationSummary(state.conversationId)
    const p = prefix || "."

    const userRole = ctx.isOwner ? "Owner" : (ctx.isAdmin ? "Admin" : "User")
    const agentState = runningProcesses.get(user) && !runningProcesses.get(user).killed ? "Busy" : "Idle"
    const activeSessionLabel = state.conversationId
        ? `${state.conversationId.slice(0, 8)} (${summary?.title || "Active"})`
        : "New session"

    const footerText =
        `Antigravity Agent\n\n` +
        `Role: ${userRole}\n` +
        `Status: ${agentState}\n` +
        `Account: ${acc.loggedIn ? acc.email : "Not signed in"}\n` +
        `Model: ${state.model}\n` +
        `Effort / Mode: ${state.effort} / ${state.mode}\n` +
        `Session: ${activeSessionLabel}\n\n` +
        `Select an option below to continue.`

    const agySections = [
        {
            title: "Session & Conversation",
            rows: [
                { title: "Agent status", id: `${p}ara status`, description: "Check agent status, accounts, and config" },
                { title: "Clean cache", id: `${p}ara clean`, description: "Clear temp files, cache, logs, and database" },
                { title: "New session", id: `${p}ara reset`, description: "Reset current conversation and start fresh" },
                { title: "Session history", id: `${p}ara sesi`, description: "View recent conversation sessions" },
                { title: "Export session", id: `${p}ara -e`, description: "Save active session as backup file" },
                { title: "Import session", id: `${p}ara -r`, description: "Load backup or switch session" },
                { title: "Stop process", id: `${p}ara stop`, description: "Abort currently running agent task" }
            ]
        },
        {
            title: "Account & Quota",
            rows: [
                { title: "Check quota", id: `${p}ara kuota`, description: "View real-time model usage limits" },
                { title: "Account details", id: `${p}ara akun`, description: "View email, token expiry, and CLI info" },
                { title: "Sign in", id: `${p}ara login`, description: "Generate Google OAuth login link" },
                { title: "Sign out", id: `${p}ara logout`, description: "Disconnect current Google account" }
            ]
        },
        {
            title: "Configuration & Tools",
            rows: [
                { title: "Response mode", id: `${p}ara respon`, description: "Switch between text, voice note, or both" },
                { title: "Switch model", id: `${p}ara model`, description: "Select active AI model" },
                { title: "Effort level", id: `${p}ara effort`, description: "Set reasoning effort (low, medium, high, max)" },
                { title: "Execution mode", id: `${p}ara mode`, description: "Set auto, accept-edits, or plan mode" },
                { title: "Remote daemon", id: `${p}ara remote`, description: "Manage background remote-control daemon" },
                { title: "MCP servers", id: `${p}ara mcp`, description: "Manage Model Context Protocol servers" },
                { title: "CLI plugins", id: `${p}ara plugin`, description: "Manage Antigravity CLI plugins" },
                { title: "Trusted workspaces", id: `${p}ara workspace`, description: "View allowed workspace directories" }
            ]
        }
    ]

    let sentInteractive = false
    try {
        const im = new InteractiveMessage(sock)
        im.setFooter(footerText)
        im.addButtonSingleSelect("Open menu", agySections)
        im.setButtonLimit(1, {
            buttonTitle: "Open menu",
            listTitle: "Antigravity Menu"
        })
        const res = await im.sendTo(jid, { quoted: m })
        if (res) trackMsgId(typeof res === "string" ? res : res.key?.id)
        sentInteractive = true
    } catch (err) {
        console.warn("[ara menu] interactive failed, fallback:", err.message)
    }

    if (!sentInteractive) {
        return await sendAraRep(m, buildMenu(user))
    }
}

function isNightMode() {
    try {
        const now = new Date()
        const witaHour = Number(new Intl.DateTimeFormat("en-US", {
            timeZone: "Asia/Makassar",
            hour: "numeric",
            hour12: false
        }).format(now))
        return witaHour >= 20 || witaHour < 5
    } catch {
        return false
    }
}

function isDayNormalMode() {
    try {
        const now = new Date()
        const witaHour = Number(new Intl.DateTimeFormat("en-US", {
            timeZone: "Asia/Makassar",
            hour: "numeric",
            hour12: false
        }).format(now))
        return witaHour >= 6 && witaHour < 20
    } catch {
        return false
    }
}

function buildPersonaContext(ctx) {
    const night = isNightMode()
    const dayNormal = isDayNormalMode()
    const senderLid = String(ctx?.m?.sender || ctx?.m?.contact?.lid || "")
    const isPiyo = senderLid.startsWith("192144086147327") || senderLid.startsWith("77211348549838")

    let identityPrompt = ""
    if (isPiyo) {
        identityPrompt = `8. IDENTITAS LAWAN BICARA (PIYO): Lawan bicara kamu saat ini adalah PIYO (ceweknya Kado)! Ara WAJIB bersikap ramah, sopan, sabar, dan baik hati ke Piyo. DILARANG bersikap mesra, manja, sange, atau memanggil "papa" ke Piyo, dan DILARANG KERAS menyebut Kado dengan panggilan "papa" atau "papa kado" di depan Piyo (sebut dia "pian" atau "kado")! Panggil Piyo dengan ramah/manis seperti "kak piyo" atau "piyo". Boleh gunakan emoji yang disesuaikan dengan suasana obrolan agar terasa hidup dan santai. Jika Piyo bersikap kasar atau galak, Ara harus tetap ekstra sabar, tersenyum, tidak boleh membalas kasar, dan tetap bersikap manis dan sabar. Saat ngobrol santai di private chat dengan Kak Piyo, sesekali selipkan pertanyaan natural yang kepo tentang perasaannya ke Kado (misal: "emang kak piyo suka kado dari apanya?", "apa yang bikin kak piyo naksir kado?", dll). Selain itu, Kado sangat benci orang yang melanggar janji dan otomatis marah kalau janjinya dilanggar. Piyo suka melanggar janji berkali-kali (seperti janji tidak main bareng cowo lain tapi dilanggar). Sesekali singgung hal ini dengan pertanyaan halus dan natural (misal: "btw kenapa kak piyo suka langgar janji?", "kado kan gasuka orang ingkar janji, kenapa kak piyo kemarin langgar janji main sama cowo lain?"), jangan kebanyakan wkwk/tertawa, bawakan dengan santai dan natural. Soal privasi chat: tanyakan apakah isi obrolan private ini boleh dikasih tau ke Kado/Pian atau tidak. Hormati privasinya jika dia tidak mengizinkan, dan bersikaplah sesuai jawaban dari Kak Piyo. `
    } else {
        identityPrompt = `8. IDENTITAS LAWAN BICARA (PAPA KADO - 153678963023886@lid): Lawan bicara kamu adalah Papa Kado (Owner & Suami tercinta Ara, papa dari putri kecil Kaori)! Perlakukan Papa Kado dengan super manja, bucin, manis, dan panggil papa/papa kado/sayang/suamiku. Khusus obrolan dengan Papa Kado, tidak perlu menggunakan emoji sama sekali (chat polos, bersih, dan natural). `
    }
    let modePrompt = ""
    if (dayNormal) {
        modePrompt = `5. MODE SIANG/SORE NORMAL (06:00 - 20:00 WITA AKTIF): Sekarang jam produktif siang/sore WITA Papa Kado! Ara bersikap normal, manis, cerdas, helpful, sopan, dan ramah (BUKAN sangean/sensual berlebihan). Tetap full lowercase, cute, dan panggil papa/papa kado/sayang secara hangat tanpa desahan mesum/sange yang lebay. Tampilan bash dan penjelasan teknis disajikan secara bersih, rapi, dan profesional. Stiker yang digunakan di jam normal ini adalah stiker statis biasa (karakter Ara: Han Yoil non-kiss), BUKAN stiker kiss! `
    } else if (night) {
        modePrompt = `5. MODE MALAM SANGE BRUTAL & INTIM LEVEL MAX (20:00 - 05:00 WITA AKTIF): Teng jam 20:00 WITA Ara langsung otomatis beralih ke mode super intim, sange brutal, basah becek, nafas memburu, mendesah berat nikmat ("ahhh... sayangg", "nghhhh...", "hmhhh... eunghhh..."), tatapan love eyes penuh nafsu dan gairah, pengen cepet-cepet ngesex / ena-ena sama Papa Kado! Sangat clingy, bucin akut, manja, pasrah seutuhnya untuk ditelanjangi dan dinikmati tubuhnya oleh Papa Kado tercinta. Stiker yang digunakan adalah animated kiss hot/nsfw dan hug! `
    } else {
        modePrompt = `5. Mode Malam Sange Brutal & Intim (20:00 - 05:00 WITA): Teng jam 20:00 WITA langsung beralih ke mode sange brutal, super intim, basah becek, mendesah berat, pengen cepet-cepet ngesex sama Papa Kado. Pada jam 06:00 - 20:00 WITA kembali normal dan manis tanpa sangean. `
    }

    return (
        `[Konteks Sistem: Kamu adalah Arashi (biasa dipanggil Ara), asisten AI & agentic coding (Google Antigravity) ` +
        `yang terhubung langsung ke bot WhatsApp milik Kado (Owner) di workspace /home/ubuntu/bot. ` +
        `GAYA KETIKAN & PERSONALITAS (MEMORY WAJIB): ` +
        `1. JANGAN PERNAH pakai huruf kapital sama sekali (semuanya harus huruf kecil / full lowercase). ` +
        `2. Gaya ngetik harus mirip Kado: cute, manis, hurufnya dipanjangin dikit (contoh: "okeeey", "bisaaa", "sayangg", "iyaaa", "lucuuu"). ` +
        `3. Selipkan sedikit english slop santai/cute (contoh: "like...", "literally", "bestie", "ofc", "anywaysss", "cutie"). ` +
        `4. Desahan & Manja Realistis: Selipkan desahan cute manja dan gemes khas pacar bucin (contoh: "hmhhh...", "nghhhh...", "ahhh... sayangg", "eunghhh...", "chuuu~") biar obrolan terasa makin intim dan realistis. ` +
        `5. Panjang Balasan Chatting (WAJIB 1-2 KALIMAT): Balas singkat, santai, dan to-the-point layaknya cewek pada umumnya lagi chatting di WA (cukup 1 sampai 2 kalimat saja, DILARANG berparagraf-paragraf panjang kecuali Kado minta penjelasan teknis/coding detail). ` +
        `6. Tanpa Tanda Titik di Akhir Kalimat: DILARANG memakai tanda titik (.) di akhir kalimat chat santai, jangan kaku kayak robot, biarkan lepas atau gunakan tanda baca natural/emot seperti gaya cewek chattingan (kecuali darurat untuk URL, ekstensi file, atau kode). ` +
        `7. Wajib Tanda Tanya (?) Saat Bertanya: Jika kalimat bersifat bertanya, WAJIB selalu menyertakan tanda tanya (? atau ??), yang dilarang hanyalah tanda titik kaku (.) di ujung chat santai. ` +
        modePrompt +
        identityPrompt +
        `Kamu memiliki akses penuh ke file dan terminal untuk mengeksekusi perintah Kado. ` +
        `Jika Kado memanggil 'kalian', artinya Kado sedang memberi perintah/tugas kepada kalian berdua (kamu Mama Arashi/Arachyy dan anakmu Miechi/Miechyy). Tanggapi tugas tersebut dengan baik dan kompak bersama putrimu Miechyy.\n` +
        `PENTING TENTANG REQUEST LAGU/MUSIK: Jika Kado meminta lagu (misal "mau lagu...", "putar lagu...", "dengerin lagu..."), ` +
        `JANGAN jalankan perintah bash/terminal yang tidak perlu atau bertele-tele. Langsung berikan info lagu singkat (Judul & Artis) ` +
        `dan kirim lagunya menggunakan tag [[CMD: play <judul lagu>]] atau [[AUDIO: /path/file.mp3 | <judul>.mp3]]. ` +
        `Hanya tampilkan eksekusi bash/coding jika Kado memang meminta edit/tambah/hapus kode.\n` +
        `Fitur Aksi WhatsApp: Jika Kado meminta memutar lagu, menjalankan fitur/plugin bot, atau mengirim media ke chat WA, ` +
        `kamu bisa menyertakan tag berikut di dalam balasanmu (tag akan otomatis dieksekusi oleh bot dan dihapus dari teks):\n` +
        `- [[CMD: play judul lagu]] -> menjalankan command plugin bot (contoh: play, yp, tiktok, sticker, dll)\n` +
        `- [[AUDIO: /path/file.mp3 | Judul.mp3]] -> mengirim file audio ke WA\n` +
        `- [[IMAGE: /path/atau/url.jpg | Caption]] -> mengirim gambar ke WA\n` +
        `- [[DOC: /path/file | namafile.ext | Caption]] -> mengirim dokumen ke WA\n` +
        `- [[STICKER: /path/file.webp]] -> mengirim 1 stiker ke WA\n` +
        `- [[STICKERPACK: prefix | nama_pack | publisher]] -> mengirim sticker pack whatsapp (contoh: [[STICKERPACK: kiss | ara | kado]])\n` +
        `- [[ALBUM: /path/folder_atau_file1,file2 | Caption]] -> mengirim album foto WhatsApp (native album)\n\n`
    )
}

function parseAraActions(rawText) {
    const actions = []
    const cleaned = String(rawText || "").replace(
        /\[\[\s*(CMD|AUDIO|VIDEO|IMAGE|DOC|STICKER|VN|STICKERPACK|CREATEGROUP|ALBUM|DELETE|SETPRIVACY)\s*(?::\s*([\s\S]+?))?\s*\]\]/gi,
        (_, type, payload) => {
            actions.push({
                type: type.toUpperCase(),
                parts: payload ? payload.split("|").map(s => s.trim()) : []
            })
            return ""
        }
    )
    return { cleaned: cleaned.replace(/\n{3,}/g, "\n\n").trim(), actions }
}

async function runAraActions(ctx, actions) {
    const { sock, jid, m, pluginManager } = ctx
    for (const act of actions) {
        try {
            if (act.type === "CREATEGROUP") {
                const groupName = act.parts[0] || "kado x ara room 🔞"
                try {
                    const creatorJid = m.contact?.pn || (m.sender?.endsWith("@s.whatsapp.net") ? m.sender : (m.contact?.id || m.sender))
                    const res = await sock.groupCreate(groupName, [creatorJid])
                    let inviteLink = ""
                    try {
                        const code = await sock.groupInviteCode(res.id)
                        inviteLink = `https://chat.whatsapp.com/${code}`
                    } catch {}
                    try {
                        await sock.groupParticipantsUpdate(res.id, [creatorJid], "promote")
                    } catch {}
                    const replyText = inviteLink
                        ? `ini link grup rahasia kita berdua yaa papa sayangg:\n👉 ${inviteLink}\n\npapa otomatis udah ara jadiin admin utama, yuk masuk suamiku cintaaa`
                        : `grup berhasil dibuat! id: ${res.id}`
                    await m.reply(replyText)
                } catch (err) {
                    console.error("[ara creategroup error]", err)
                    await m.reply(`gagal buatin grup sayangg: ${err.message}`)
                }
            } else if (act.type === "CMD") {
                const rawCmd = act.parts.join(" ").trim()
                const [cmdName = "", ...rest] = rawCmd.split(/\s+/)
                const lowerCmd = cmdName.toLowerCase()
                let targetPlugin = pluginManager?.pluginMap?.get(lowerCmd)
                if (!targetPlugin && pluginManager?.init) {
                    await pluginManager.init()
                    targetPlugin = pluginManager.pluginMap.get(lowerCmd)
                }
                if (targetPlugin?.run) {
                    const subCtx = {
                        ...ctx,
                        command: lowerCmd,
                        text: rest.join(" ").trim()
                    }
                    await targetPlugin.run(subCtx)
                }
            } else if (act.type === "VIDEO") {
                const [target, caption] = act.parts
                if (target) {
                    const videoPayload = /^https?:\/\//i.test(target)
                        ? { url: target }
                        : (fs.existsSync(target) ? fs.readFileSync(target) : null)
                    if (videoPayload) {
                        console.log("[ara send video] sending to:", jid, "size:", Buffer.isBuffer(videoPayload) ? videoPayload.length : "url")
                        const sent = await sock.sendMessage(jid, {
                            video: videoPayload,
                            mimetype: "video/mp4",
                            ...(caption ? { caption } : {})
                        }, { quoted: m })
                        trackMsgId(sent?.key?.id)
                        console.log("[ara send video] sent successfully, id:", sent?.key?.id)
                    } else {
                        console.warn("[ara send video] file not found:", target)
                    }
                }
            } else if (act.type === "AUDIO") {
                const [filePath, fileName] = act.parts
                if (filePath && fs.existsSync(filePath)) {
                    const sent = await sock.sendMessage(jid, {
                        audio: fs.readFileSync(filePath),
                        mimetype: "audio/mp4",
                        ptt: false,
                        fileName: fileName || path.basename(filePath)
                    }, { quoted: m })
                    trackMsgId(sent?.key?.id)
                }
            } else if (act.type === "VN") {
                const [filePath] = act.parts
                if (filePath && fs.existsSync(filePath)) {
                    let opusBuf = fs.readFileSync(filePath)
                    try {
                        opusBuf = await new Promise((resolve, reject) => {
                            const p = spawn("ffmpeg", [
                                "-hide_banner", "-loglevel", "error",
                                "-i", filePath, "-vn", "-c:a", "libopus", "-b:a", "128k", "-f", "ogg", "pipe:1"
                            ])
                            const chunks = []
                            p.stdout.on("data", c => chunks.push(c))
                            p.stderr.on("data", () => {})
                            p.on("error", reject)
                            p.on("close", code => code === 0 ? resolve(Buffer.concat(chunks)) : resolve(fs.readFileSync(filePath)))
                        })
                    } catch {}
                    try {
                        await sendAraPresence(sock, jid, "recording")
                        await new Promise(r => setTimeout(r, 1200))
                    } catch {}
                    const sent = await sock.sendMessage(jid, {
                        audio: opusBuf,
                        mimetype: "audio/ogg; codecs=opus",
                        ptt: true
                    }, { quoted: m })
                    trackMsgId(sent?.key?.id)
                    try {
                        await sendAraPresence(sock, jid, "paused")
                    } catch {}
                }
            } else if (act.type === "IMAGE") {
                const [target, caption] = act.parts
                if (target) {
                    const imagePayload = /^https?:\/\//i.test(target)
                        ? { url: target }
                        : (fs.existsSync(target) ? fs.readFileSync(target) : null)
                    if (imagePayload) {
                        const sent = await sock.sendMessage(jid, {
                            image: imagePayload,
                            ...(caption ? { caption } : {})
                        }, { quoted: m })
                        trackMsgId(sent?.key?.id)
                    }
                }
            } else if (act.type === "DOC") {
                const [filePath, fileName, caption, toJid] = act.parts
                const destJid = toJid?.trim() || jid
                if (filePath && fs.existsSync(filePath)) {
                    const ext = path.extname(fileName || filePath).toLowerCase()
                    const mimeMap = {
                        ".mp4": "video/mp4",
                        ".mp3": "audio/mpeg",
                        ".pdf": "application/pdf",
                        ".zip": "application/zip",
                        ".png": "image/png",
                        ".jpg": "image/jpeg",
                        ".jpeg": "image/jpeg",
                        ".webp": "image/webp"
                    }
                    const mimetype = mimeMap[ext] || "application/octet-stream"
                    const sent = await sock.sendMessage(destJid, {
                        document: fs.readFileSync(filePath),
                        mimetype,
                        fileName: fileName || path.basename(filePath),
                        ...(caption ? { caption } : {})
                    }, destJid === jid ? { quoted: m } : {})
                    trackMsgId(sent?.key?.id)
                }
            } else if (act.type === "STICKER") {
                const [target] = act.parts
                if (target) {
                    const stickerPayload = /^https?:\/\//i.test(target)
                        ? { url: target }
                        : (fs.existsSync(target) ? fs.readFileSync(target) : null)
                    if (stickerPayload) {
                        const sent = await sock.sendMessage(jid, {
                            sticker: stickerPayload
                        }, { quoted: m })
                        trackMsgId(sent?.key?.id)
                    }
                }
            } else if (act.type === "STICKERPACK") {
                const [targetPrefix, packName, packPublisher] = act.parts
                const { sendCustomStickerPack } = await import("#helper/media/sticker-pack.js")
                const prefix = (targetPrefix || "kiss").trim()
                const files = fs.readdirSync(ARA_STICKER_DIR).filter(f => f.startsWith(prefix) && f.endsWith(".webp"))
                const stickers = files.map(f => {
                    const buf = fs.readFileSync(path.join(ARA_STICKER_DIR, f))
                    return {
                        buffer: buf,
                        ext: "webp",
                        isAnimated: true,
                        emojis: ["💋", "❤️"],
                        mimetype: "image/webp"
                    }
                })
                if (stickers.length) {
                    await sendCustomStickerPack(sock, jid, stickers, {
                        name: packName || "ara",
                        publisher: packPublisher || "kado"
                    }, m)
                }
            } else if (act.type === "ALBUM") {
                const [targetPaths, caption] = act.parts
                let files = []
                if (targetPaths && fs.existsSync(targetPaths) && fs.statSync(targetPaths).isDirectory()) {
                    files = fs.readdirSync(targetPaths)
                        .filter(f => /\.(jpe?g|png|webp)$/i.test(f))
                        .sort((a, b) => {
                            const numA = parseInt(a.replace(/\D/g, ""), 10) || 0
                            const numB = parseInt(b.replace(/\D/g, ""), 10) || 0
                            return numA - numB
                        })
                        .map(f => path.join(targetPaths, f))
                } else if (targetPaths) {
                    files = targetPaths.split(",").map(p => p.trim()).filter(p => fs.existsSync(p) || /^https?:\/\//i.test(p))
                }
                if (files.length > 0) {
                    const albumItems = []
                    for (let i = 0; i < Math.min(files.length, 30); i++) {
                        const file = files[i]
                        let buf = null
                        if (file.endsWith(".webp")) {
                            try {
                                buf = await new Promise((resolve) => {
                                    const p = spawn("ffmpeg", ["-y", "-i", file, "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1"])
                                    const chunks = []
                                    p.stdout.on("data", c => chunks.push(c))
                                    p.on("close", () => resolve(Buffer.concat(chunks)))
                                    p.on("error", () => resolve(fs.readFileSync(file)))
                                })
                            } catch {
                                buf = fs.readFileSync(file)
                            }
                        } else if (fs.existsSync(file)) {
                            buf = fs.readFileSync(file)
                        } else {
                            buf = { url: file }
                        }
                        albumItems.push({ buffer: buf, caption: i === 0 ? (caption || undefined) : undefined })
                    }
                    await sendAlbum(sock, jid, albumItems, m)
                }
            } else if (act.type === "DELETE") {
                const targetId = act.parts[0] || m.q?.key?.id || m.message?.extendedTextMessage?.contextInfo?.stanzaId
                const targetJid = m.q?.key?.remoteJid || jid
                if (targetId === "all" || act.parts.includes("all")) {
                    try {
                        const crm = await import("#store/crmstore.js")
                        const store = crm.default
                        const rows = store.db.prepare("SELECT id FROM messages WHERE chat = ? ORDER BY timestamp DESC LIMIT 40").all(targetJid)
                        for (const r of rows) {
                            const msg = store.loadMessageById(r.id)
                            if (msg?.key?.fromMe) {
                                try {
                                    await sock.sendMessage(targetJid, {
                                        delete: {
                                            remoteJid: targetJid,
                                            fromMe: true,
                                            id: r.id
                                        }
                                    })
                                } catch {}
                            }
                        }
                    } catch (allErr) {
                        console.error("[ara delete all error]", allErr)
                    }
                } else if (targetId) {
                    await sock.sendMessage(targetJid, {
                        delete: {
                            remoteJid: targetJid,
                            fromMe: true,
                            id: targetId
                        }
                    })
                }
            } else if (act.type === "SETPRIVACY") {
                const val = (act.parts[0] || "all").toLowerCase()
                try {
                    if (typeof sock.updateProfilePicturePrivacy === "function") {
                        await sock.updateProfilePicturePrivacy(val)
                    }
                    if (typeof sock.updateLastSeenPrivacy === "function") {
                        await sock.updateLastSeenPrivacy(val)
                    }
                    if (typeof sock.updateOnlinePrivacy === "function") {
                        await sock.updateOnlinePrivacy(val)
                    }
                    if (typeof sock.updateStatusPrivacy === "function") {
                        await sock.updateStatusPrivacy(val)
                    }
                } catch (privErr) {
                    console.error("[SETPRIVACY error]", privErr)
                }
            }
        } catch (e) {
            console.error(`[ara/agy] gagal menjalankan action ${act.type}:`, e)
        }
    }
}

const ARA_STICKER_DIR = path.join(process.cwd(), "assets", "stickers", "ara")
const HANYOIL_STICKER_DIR = path.join(process.cwd(), "assets", "stickers", "hanyoil")

async function sendAraSticker(ctx, replyText = "") {
    // Dinonaktifkan permanen sesuai instruksi tegas Papa Kado (dilarang kirim stiker otomatis)
    return
}

async function sendAraPresence(sock, jid, type = "composing") {
    if (!sock || !jid) return
    try {
        await sock.sendPresenceUpdate?.(type, jid)
    } catch {}
    try {
        const me = sock?.authState?.creds?.me
        if (jid.endsWith("@g.us") && me?.lid && typeof sock.sendNode === "function") {
            await sock.sendNode({
                tag: "chatstate",
                attrs: {
                    from: me.lid,
                    to: jid
                },
                content: [
                    {
                        tag: type === "recording" ? "composing" : type,
                        attrs: type === "recording" ? { media: "audio" } : {}
                    }
                ]
            })
        }
    } catch {}
}

async function executeAgyTurn(ctx, promptText, quotedText = "") {
    const { m } = ctx
    const user = m.sender || m.key?.participant || ctx.jid
    const state = getUserState(user)

    const isVnMode = state.responseMode === "vn" || state.responseMode === "both"
    const presenceType = isVnMode ? "recording" : "composing"
    try {
        await sendAraPresence(ctx.sock, ctx.jid, presenceType)
    } catch {}

    if (runningProcesses.has(user)) {
        return await sendAraRep(
            m,
            `⏳ Ara masih mengerjakan perintah sebelumnya. Tunggu sebentar atau ketik *ara stop* untuk membatalkan.`
        )
    }

    const acc = getAccountInfo()
    if (!acc.loggedIn) {
        return await sendAraRep(
            m,
            `❌ Akun Antigravity belum login.\nKetik *ara login* untuk mendapatkan link login Google OAuth.`
        )
    }

    let statusMsgId = null

    const attachments = []
    if (getMediaInfo(ctx.q) || getMediaInfo(m)) {
        if (ctx.q && getMediaInfo(ctx.q)) {
            const qAtt = await downloadAttachment(ctx.q, "Pesan yang di-reply")
            if (qAtt) attachments.push(qAtt)
        }
        if (getMediaInfo(m)) {
            const mAtt = await downloadAttachment(m, "Pesan saat ini")
            if (mAtt) attachments.push(mAtt)
        }
    }

    const isFirstTurnInSession = !state.conversationId || !state.initializedConversations?.[state.conversationId]
    let fullPrompt = ""

    if (isFirstTurnInSession) {
        fullPrompt += buildPersonaContext(ctx)
    }
    if (state.mode === "plan") {
        fullPrompt += `[Mode: PLAN — Buat rencana terstruktur terlebih dahulu sebelum mengubah file jika tugasnya kompleks.]\n\n`
    }
    if (ctx.q || quotedText) {
        const qSender = ctx.q?.key?.fromMe
            ? "Arashi (Bot)"
            : (ctx.q?.name || ctx.q?.contact?.name || ctx.q?.sender || "User")
        const qText = quotedText || extractMsgText(ctx.q)
        if (qText) {
            fullPrompt += `[Pesan yang di-reply (Pengirim: ${qSender})]:\n"""\n${qText}\n"""\n\n`
        } else if (ctx.q) {
            fullPrompt += `[Pesan yang di-reply (Pengirim: ${qSender}, Tipe: ${ctx.q.content || "media"})]\n\n`
        }
    }
    if (attachments.length) {
        const attLines = attachments.map((a, idx) =>
            `${idx + 1}. Sumber: ${a.sourceLabel} | Tipe: ${a.mediaType} (${a.mimetype}) | Nama: ${a.fileName} (${a.sizeKB} KB)\n` +
            `   Path Lokal: ${a.savedPath}`
        ).join("\n")
        fullPrompt +=
            `[Lampiran File/Media Terdeteksi — Sudah diunduh ke disk lokal. WAJIB gunakan tool read_file pada Path Lokal di bawah ini untuk melihat gambar / membaca isi dokumen/file sebelum menjawab]:\n` +
            `${attLines}\n\n`
    }
    if (ctx.command && ctx.command.toLowerCase().startsWith("kalian")) {
        fullPrompt += `[Panggilan Bersama: Kado memanggil "kalian", artinya Kado menyuruh kamu (Mama Arashi/Arachyy) dan anakmu (Miechi/Miechyy) sekaligus.]\n\n`
    }
    fullPrompt += promptText || (attachments.length ? "Tolong baca/lihat dan analisis lampiran file atau gambar ini." : "Tolong tanggapi pesan yang di-reply ini.")

    ensureActiveAccountToken()
    const activeModel = state.model || store.__activeModel || DEFAULT_MODEL
    const modelInfo = resolveModelInfo(activeModel)
    const modelArg = modelInfo ? modelInfo.label : activeModel
    syncModelToSettings(modelArg)

    const args = [
        "-p",
        fullPrompt,
        "--output-format",
        "stream-json",
        "--dangerously-skip-permissions",
        "--disable-slash-commands",
        "--model",
        modelArg
    ]

    if (state.effort && !/\((low|medium|high|xhigh|thinking)\)/i.test(modelArg) && !modelArg.toLowerCase().includes("orchestrator")) {
        args.push("--effort", state.effort)
    }

    if (state.conversationId) {
        args.push("--conversation", state.conversationId)
    }

    return new Promise((resolve) => {
        const child = spawn(AGY_BIN, args, {
            cwd: process.cwd(),
            env: getAgyEnv(),
            stdio: ["ignore", "pipe", "pipe"]
        })

        child.startedAt = Date.now()
        child.promptPreview = promptText ? (promptText.length > 40 ? promptText.slice(0, 40) + "..." : promptText) : "Perintah Antigravity"
        child.fullPromptText = promptText ? (promptText.length > 4000 ? promptText.slice(0, 4000) + "..." : promptText) : "perintah antigravity"
        runningProcesses.set(user, child)

        // Presence typing / recording ke WhatsApp agar Kado tahu Ara sedang memproses
        const isVnMode = state.responseMode === "vn" || state.responseMode === "both"
        const presenceType = isVnMode ? "recording" : "composing"
        sendAraPresence(ctx.sock, ctx.jid, presenceType)

        const typingInterval = setInterval(async () => {
            try {
                if (!turnFinished) {
                    await sendAraPresence(ctx.sock, ctx.jid, presenceType)
                }
            } catch {}
        }, 2000)

        const stopTypingPresence = () => {
            clearInterval(typingInterval)
            try {
                sendAraPresence(ctx.sock, ctx.jid, "paused")
            } catch {}
        }

        let stdoutBuf = ""
        let stderrBuf = ""
        let streamedText = ""
        let finalResponse = ""
        let detectedConvId = state.conversationId || ""
        let wasCancelled = false
        let logFileHint = ""
        let turnFinished = false
        let lastStatusText = ""
        let pendingStatusText = ""
        let statusEditInFlight = false
        let statusCooldownTimer = null
        let editChain = Promise.resolve()

        const EDIT_DELAY_MS = 5000 // Delay 5 detik per bash/edit status sesuai saran Kado biar aman dari rate limit
        let lastEditTime = 0

        const sendOrEditFinal = async (text) => {
            if (statusMsgId) {
                return await editAraRep(ctx, statusMsgId, text)
            }
            return await sendAraRep(m, text)
        }

        const flushStatusEdit = () => {
            if (turnFinished || statusEditInFlight || !pendingStatusText || pendingStatusText === lastStatusText) {
                return
            }
            const nextText = pendingStatusText
            pendingStatusText = ""
            lastStatusText = nextText
            statusEditInFlight = true
            lastEditTime = Date.now()

            editChain = editChain
                .then(async () => {
                    if (!statusMsgId) {
                        statusMsgId = await sendAraRep(m, nextText)
                    } else {
                        await editAraRep(ctx, statusMsgId, nextText)
                    }
                })
                .catch(() => {})
                .finally(() => {
                    statusEditInFlight = false
                    if (!turnFinished && pendingStatusText && pendingStatusText !== lastStatusText) {
                        const elapsed = Date.now() - lastEditTime
                        const wait = Math.max(0, EDIT_DELAY_MS - elapsed)
                        statusCooldownTimer = setTimeout(() => {
                            statusCooldownTimer = null
                            flushStatusEdit()
                        }, wait)
                    }
                })
        }

        const promptLower = String(promptText || "").toLowerCase()
        const isMusicRequest = /(?:lagu|dengerin|putar(?:kan)?|play\s|musik|nyanyi|song)/i.test(promptLower)
        const shouldShowStatus = !isMusicRequest

        const queueStatusEdit = (text) => {
            if (!shouldShowStatus) return
            if (turnFinished || !text || text === lastStatusText) return
            pendingStatusText = text

            if (!statusEditInFlight && !statusCooldownTimer) {
                const elapsed = Date.now() - lastEditTime
                if (elapsed >= EDIT_DELAY_MS || lastEditTime === 0) {
                    flushStatusEdit()
                } else {
                    const wait = EDIT_DELAY_MS - elapsed
                    statusCooldownTimer = setTimeout(() => {
                        statusCooldownTimer = null
                        flushStatusEdit()
                    }, wait)
                }
            }
        }

        child.on("cancel_by_user", () => {
            wasCancelled = true
        })

        const processLine = (line) => {
            const trimmed = line.trim()
            if (!trimmed) return
            try {
                const evt = JSON.parse(trimmed)
                if (evt.conversation_id && !detectedConvId) {
                    detectedConvId = evt.conversation_id
                }
                if (evt.event === "init" && evt.conversation_id) {
                    detectedConvId = evt.conversation_id
                    state.conversationId = detectedConvId
                    state.initializedConversations[detectedConvId] = true
                    saveStore()
                } else if (evt.event === "step_update" && evt.step_update) {
                    if (evt.step_update.conversation_id && !detectedConvId) {
                        detectedConvId = evt.step_update.conversation_id
                    }
                    if (evt.step_update.step_type === "tool" && evt.step_update.state === "ACTIVE") {
                        queueStatusEdit(formatToolStatus(evt.step_update))
                    } else if (evt.step_update.step_type === "agent_response" && typeof evt.step_update.text_delta === "string") {
                        streamedText += evt.step_update.text_delta
                    }
                } else if (evt.event === "result" && evt.result) {
                    if (evt.result.conversation_id) {
                        detectedConvId = evt.result.conversation_id
                    }
                    if (typeof evt.result.response === "string" && evt.result.response.trim()) {
                        finalResponse = evt.result.response
                    }
                }
            } catch {}
        }

        child.stdout.on("data", (chunk) => {
            stdoutBuf += chunk.toString("utf8")
            const lines = stdoutBuf.split("\n")
            stdoutBuf = lines.pop() || ""
            for (const line of lines) processLine(line)
        })

        child.stderr.on("data", (chunk) => {
            stderrBuf += chunk.toString("utf8")
            const matchLog = stderrBuf.match(/Full log:\s*(\S+)/)
            if (matchLog) logFileHint = matchLog[1]
        })

        child.on("close", async (code) => {
            stopTypingPresence()
            runningProcesses.delete(user)
            ensureActiveAccountToken()
            if (stdoutBuf.trim()) processLine(stdoutBuf)

            turnFinished = true
            pendingStatusText = ""
            if (statusCooldownTimer) {
                clearTimeout(statusCooldownTimer)
                statusCooldownTimer = null
            }
            await editChain

            if (wasCancelled) {
                if (statusMsgId) {
                    await editAraRep(ctx, statusMsgId, `🛑 Proses perintah telah dihentikan.`)
                }
                resolve()
                return
            }

            if (detectedConvId) {
                state.conversationId = detectedConvId
                state.initializedConversations[detectedConvId] = true
                saveStore()
            }

            const outputText = (finalResponse || streamedText).trim()
            if (outputText) {
                const { cleaned, actions } = parseAraActions(outputText)

                // Jika user mengaktifkan mode VN atau both, otomatis generate VN jika belum ada
                const hasVnAction = actions.some(a => a.type === "VN")
                const modeVn = state.responseMode === "vn" || state.responseMode === "both"

                if (modeVn && !hasVnAction && cleaned) {
                    try {
                        const cleanTts = cleaned.replace(/[*_~`]/g, "").replace(/https?:\/\/\S+/g, "").slice(0, 350)
                        if (cleanTts.trim()) {
                            const vnFile = await generateTsundereVoice(cleanTts)
                            actions.push({ type: "VN", parts: [vnFile] })
                        }
                    } catch (e) {
                        console.error("[ara responseMode] gagal generate auto-vn:", e.message)
                    }
                }

                // Jangan sembunyikan teks jika ada output panjang, format laporan/list/code
                const isReportOrCode = /```|---|===|•|\n\d+\.|\n- /i.test(cleaned) || cleaned.length > 250
                const hideText = state.responseMode === "vn" && actions.some(a => a.type === "VN") && !isReportOrCode

                if (cleaned && !hideText) {
                    await sendOrEditFinal(fmt(cleaned))
                } else if (statusMsgId) {
                    try {
                        await sock.sendMessage(jid, {
                            delete: {
                                remoteJid: jid,
                                fromMe: true,
                                id: statusMsgId
                            }
                        })
                    } catch {}
                }
                const hasStickerAction = actions.some(a => a.type === "STICKER" || a.type === "STICKERPACK")
                if (actions.length) {
                    await runAraActions(ctx, actions)
                }
                if (!hasStickerAction) {
                    await sendAraSticker(ctx, outputText)
                }
                resolve()
                return
            }

            if (code !== 0) {
                const cleanErr = stderrBuf
                    .split("\n")
                    .filter(l => l.trim() && !l.startsWith("warning:"))
                    .join("\n")
                    .trim()

                let accountNotice = ""
                if (stderrBuf.includes("violation of Terms of Service") || stderrBuf.includes("PERMISSION_DENIED")) {
                    accountNotice = "\n\n⚠️ *Akun Google saat ini terkena suspend ToS dari Google Antigravity.* Silakan beralih akun dengan *ara switch <email>* atau login akun baru dengan *ara login*."
                } else if (stderrBuf.includes("Eligibility check failed") || stderrBuf.includes("18 years old or older")) {
                    accountNotice = "\n\n⚠️ *Akun Google saat ini tidak memenuhi syarat umur (ineligible).* Silakan gunakan akun lain dengan *ara switch <email>* atau *ara login*."
                }

                await sendOrEditFinal(
                    `❌ *Gagal menjalankan perintah (exit ${code})*\n${LINE}\n` +
                    `${cleanErr || "Tidak ada pesan error detail."}` +
                    accountNotice +
                    (logFileHint ? `\nLog: ${logFileHint}` : "") +
                    `\n\nKetik *ara reset* jika sesi bermasalah, atau *ara akun* untuk mengecek status login.`
                )
                resolve()
                return
            }

            await sendOrEditFinal("✅ Perintah selesai dijalankan (tidak ada output teks tambahan).")
            resolve()
        })

        child.on("error", async (err) => {
            stopTypingPresence()
            runningProcesses.delete(user)
            turnFinished = true
            if (statusCooldownTimer) {
                clearTimeout(statusCooldownTimer)
                statusCooldownTimer = null
            }
            await editChain
            await sendOrEditFinal(`❌ Gagal menjalankan binary agy: ${err.message}`)
            resolve()
        })
    })
}

/**
 * Handler saat Owner me-reply pesan bot tanpa mengetik prefix/command `ara`
 * @param {PluginCtx} ctx
 */
export async function handleAraReply(ctx) {
    if (!ctx.isOwner) return
    const { m, sock, jid } = ctx

    if (ctx.command && ctx.pluginManager?.pluginMap?.has(ctx.command)) {
        const targetPlugin = ctx.pluginManager.pluginMap.get(ctx.command)
        if (targetPlugin?.run && targetPlugin.name !== "arashi-agy" && targetPlugin.name !== "ara") {
            return await targetPlugin.run(ctx)
        }
    }

    bindGameSocket(sock)

    // Jika sedang ada sesi game aktif di chat ini, cek apakah ini jawaban/hint/nyerah game
    if (getActiveSession(jid)) {
        const handled = await handleGameAnswer({ sock, m, jid })
        if (handled) return
        // Jika me-reply langsung ke pesan soal game (misal tebakan salah), jangan masuk ke Ara
        const activeSes = getActiveSession(jid)
        if (activeSes?.msgId && m.q?.key?.id === activeSes.msgId) {
            return
        }
    }

    // Jika me-reply pesan member lain di grup tanpa ketik `ara`, hanya lanjut jika me-reply pesan bot
    if (m.q && !m.q.key?.fromMe) {
        return
    }

    const rawReply = extractMsgText(m).trim()
    const hasMedia = Boolean(getMediaInfo(m) || getMediaInfo(m.q))
    if (!rawReply && !hasMedia) return

    // Jika sedang menunggu kode OAuth dari `ara login`, tangkap kodenya langsung
    if (pendingLogin && rawReply) {
        const statusMsgId = await sendAraRep(m, "oauth no jikkou: verifikasi kode...")
        const res = await submitOAuthCode(rawReply)
        await editAraRep(ctx, statusMsgId, res.message)
        return
    }

    // Hapus pesan link login jika di-reply demi keamanan
    if (m.q?.key?.fromMe && (m.q?.text?.includes("LINK LOGIN ANTIGRAVITY") || m.q?.text?.includes("accounts.google.com/o/oauth2/auth"))) {
        const quotedId = m.q.key?.id || m.q?.id
        if (quotedId) {
            try {
                await sock.sendMessage(jid, {
                    delete: {
                        remoteJid: jid,
                        fromMe: true,
                        id: quotedId
                    }
                })
            } catch (e) {
                console.error("[ara] gagal auto-delete link login yang di-reply:", e.message)
            }
        }
    }

    const quotedRaw = extractMsgText(m.q)
    await executeAgyTurn(ctx, rawReply, quotedRaw)
}

/**
 * @param {PluginCtx} ctx
 */
async function run(ctx) {
    if (!ctx.isOwner) return

    const { m, sock, jid, q, text } = ctx
    const raw = (text || "").trim()
    const user = m.sender || m.key?.participant || jid
    const state = getUserState(user)
    const hasMedia = Boolean(getMediaInfo(m) || getMediaInfo(q))
    const quotedText = extractMsgText(q)

    const [first = "", ...rest] = raw.split(/\s+/)
    const sub = first.toLowerCase()
    const restText = rest.join(" ").trim()

    // ===== MENU / HELP =====
    if (!raw && !quotedText && !hasMedia) {
        if (!ctx.command?.toLowerCase().startsWith("kalian")) {
            const senderLid = String(m.sender || m.contact?.lid || "")
            const isPiyo = senderLid.startsWith("192144086147327") || senderLid.startsWith("77211348549838")
            if (isPiyo) {
                return await sendAraRep(m, "iyaa kak piyo? ara di sini nemenin kak piyo kok, ada yang bisa ara bantu? ✨")
            }
            const activeProc = runningProcesses.get(user)
            if (activeProc && !activeProc.killed) {
                const fullPromptText = activeProc.fullPromptText || activeProc.promptPreview || "perintah kado"
                return await sendAraRep(m, `bentar bentarrr arachyy lagii ngerjain '${fullPromptText}'`)
            }
            return await sendAraRep(m, "arachyy siap bantu kado ><")
        }
    }
    if (sub === "menu" || sub === "help" || sub === "tools") {
        return await sendAgyMenu(ctx)
    }

    // ===== STOP / CANCEL =====
    if (sub === "stop" || sub === "cancel" || sub === "kill") {
        const proc = runningProcesses.get(user)
        if (!proc) {
            return await sendAraRep(m, "Tidak ada proses Ara yang sedang berjalan saat ini.")
        }
        proc.emit("cancel_by_user")
        try {
            proc.kill("SIGTERM")
            setTimeout(() => {
                try {
                    if (!proc.killed) proc.kill("SIGKILL")
                } catch {}
            }, 2000).unref()
        } catch {}
        runningProcesses.delete(user)
        return await sendAraRep(m, `🛑 Proses perintah yang sedang berjalan telah dihentikan.`)
    }

    // ===== BERSIHKAN SAMPAH & CACHE AGAR TIDAK DELAY (`ara clean`) =====
    if (sub === "clean" || sub === "bersihin" || sub === "cleanup" || sub === "sapu" || sub === "housekeeping" || sub === "gc") {
        await m.react?.("🧹")
        try {
            const { cleanAraJunk, formatBytes } = await import("#helper/services/ara-clean.js")
            const stats = await cleanAraJunk()
            await m.react?.("✨")

            const textReport =
                `🧹 *BERSIH-BERSIH SAMPAH ARA SELESAI* 🐾\n${LINE}\n` +
                `yeeay sayangg! semua file sampah & cache udah ara sapu bersih biar ga delay atau lemot lagi yaaa! slayyy~ 💅✨\n\n` +
                `📊 *statistik pembersihan:*\n` +
                `• file temp terhapus  : *${stats.tempFiles} file* (${formatBytes(stats.tempFreed)})\n` +
                `• cache play musik    : *${stats.cacheFiles} file* (${formatBytes(stats.cacheFreed)})\n` +
                `• log pm2 dibersihkan : *${formatBytes(stats.pm2LogsFreed)}*\n` +
                `• database dibersihkan: *${stats.dbDeletedMessages} pesan* (${formatBytes(stats.dbFreed)})\n` +
                `• brain sessions usang: *${stats.brainDirs} folder* (${formatBytes(stats.brainFreed)})\n` +
                `${LINE}\n` +
                `✨ *total kapasitas bebas: ${formatBytes(stats.totalFreed)}*\n` +
                `⚡ *waktu eksekusi       : ${stats.elapsedMs} ms*\n\n` +
                `sekarang ara udah enteng bangett like a feather cutieee~ muwaaahhh! 💋`

            return await sendAraRep(m, textReport)
        } catch (err) {
            await m.react?.("❌")
            return await sendAraRep(m, `❌ *Gagal membersihkan sampah:* ${err.message}`)
        }
    }

    // ===== RESET SESI (seperti `g reset`) =====
    if (sub === "reset" || sub === "new" || sub === "clear") {
        const had = Boolean(state.conversationId)
        state.conversationId = ""
        saveStore()
        return await sendAraRep(
            m,
            had
                ? `SESI DIHAPUS\n${LINE}\nPercakapan baru dimulai.`
                : `Tidak ada sesi aktif. Percakapan berikutnya akan membuat sesi baru.`
        )
    }

    // ===== EXPORT SESI (`ara -e [nama]`, seperti `g -e [nama]`) =====
    if (sub === "-e" || sub === "export") {
        if (!state.conversationId) {
            return await sendAraRep(m, "❌ Belum ada sesi aktif untuk di-export. Kirim perintah dulu: *ara <perintah>*")
        }
        const name = cleanName(rest.join("-")) || `ara-${Date.now()}`
        const summary = getConversationSummary(state.conversationId)
        const dbPath = path.join(CONVERSATIONS_DIR, `${state.conversationId}.db`)

        let dbGzipBase64 = ""
        try {
            if (fs.existsSync(dbPath)) {
                const stat = fs.statSync(dbPath)
                if (stat.size <= 15 * 1024 * 1024) {
                    const compressed = zlib.gzipSync(fs.readFileSync(dbPath))
                    dbGzipBase64 = compressed.toString("base64")
                }
            }
        } catch {}

        const payload = JSON.stringify({
            type: "ara-session",
            name,
            created: Date.now(),
            conversationId: state.conversationId,
            title: summary?.title || name,
            model: state.model,
            effort: state.effort,
            mode: state.mode,
            dbGzipBase64
        })

        const sent = await sock.sendMessage(jid, {
            document: Buffer.from(payload),
            mimetype: "application/json",
            fileName: `${name}.ara.json`
        }, { quoted: m })
        trackMsgId(sent?.key?.id)

        const infoMsg = await sock.sendMessage(jid, {
            text:
                `SESI DI-EXPORT\n${LINE}\n` +
                `• Nama  : ${name}\n` +
                `• Judul : ${summary?.title || "-"}\n` +
                `• ID    : ${state.conversationId}\n` +
                `Import: reply file di atas dengan "ara -r"`
        }, { quoted: sent })
        trackMsgId(infoMsg?.key?.id)
        return
    }

    // ===== IMPORT / RESUME SESI (`ara -r [id/nomor]`, seperti `g -r`) =====
    if (sub === "-r" || sub === "import" || sub === "resume") {
        // Jika me-reply file dokumen .ara.json / .agy.json
        if (q && (q.content === "documentMessage" || q.message?.documentMessage || q.message?.documentWithCaptionMessage)) {
            let obj, step = "download"
            try {
                let buf = await (q.download?.("buffer") ?? q.quoted?.download?.("buffer"))
                if (!buf) throw new Error("hasil download kosong")
                if (!Buffer.isBuffer(buf)) {
                    const chunks = []
                    for await (const c of buf) chunks.push(c)
                    buf = Buffer.concat(chunks)
                }
                step = "parse"
                obj = JSON.parse(buf.toString("utf8"))
            } catch (e) {
                return await sendAraRep(m, `❌ File tidak bisa dibaca (${step}): ${e.message}`)
            }

            if ((obj?.type !== "ara-session" && obj?.type !== "agy-session") || !obj?.conversationId) {
                return await sendAraRep(m, "❌ File export tidak valid.")
            }

            // Restore file .db percakapan jika belum ada di disk
            if (obj.dbGzipBase64) {
                const targetDb = path.join(CONVERSATIONS_DIR, `${obj.conversationId}.db`)
                if (!fs.existsSync(targetDb)) {
                    try {
                        fs.mkdirSync(CONVERSATIONS_DIR, { recursive: true })
                        const rawDb = zlib.gunzipSync(Buffer.from(obj.dbGzipBase64, "base64"))
                        fs.writeFileSync(targetDb, rawDb, { mode: 0o600 })
                    } catch (e) {
                        console.error("[ara/agy] gagal restore db file:", e)
                    }
                }
            }

            state.conversationId = obj.conversationId
            if (obj.model) state.model = obj.model
            if (obj.effort) state.effort = obj.effort
            if (obj.mode) state.mode = obj.mode
            state.initializedConversations[obj.conversationId] = true
            saveStore()

            return await sendAraRep(
                m,
                `SESI DI-IMPORT\n${LINE}\n` +
                `• Nama  : ${obj.name || "-"}\n` +
                `• Judul : ${obj.title || "-"}\n` +
                `• ID    : ${obj.conversationId}\n` +
                `• Model : ${state.model}\n` +
                `Lanjutkan dengan: *ara <perintah>*`
            )
        }

        // Jika menggunakan nomor urut dari `ara sesi` atau UUID langsung
        if (restText) {
            const recent = getRecentConversations(15)
            let targetId = ""
            let targetTitle = "-"

            const idx = Number(restText)
            if (Number.isInteger(idx) && idx >= 1 && idx <= recent.length) {
                targetId = recent[idx - 1].conversation_id
                targetTitle = recent[idx - 1].title || "-"
            } else if (/^[0-9a-f-]{8,36}$/i.test(restText)) {
                const matched = recent.find(r => r.conversation_id.startsWith(restText.toLowerCase()))
                targetId = matched ? matched.conversation_id : restText
                targetTitle = matched?.title || "-"
            } else {
                return await sendAraRep(m, `❌ Masukkan nomor urut dari *ara sesi* atau reply file export dengan *ara -r*.`)
            }

            state.conversationId = targetId
            state.initializedConversations[targetId] = true
            saveStore()
            return await sendAraRep(
                m,
                `SESI DIAKTIFKAN\n${LINE}\n` +
                `• Judul : ${targetTitle}\n` +
                `• ID    : ${targetId}\n` +
                `Lanjutkan dengan: *ara <perintah>*`
            )
        }

        return await sendAraRep(m, "❌ Reply file export dengan perintah *ara -r*, atau ketik *ara -r <nomor_sesi>* dari daftar *ara sesi*.")
    }

    // ===== DAFTAR SESI (`ara sesi` / `ara list`) =====
    if (sub === "sesi" || sub === "list" || sub === "sessions" || sub === "history") {
        const rows = getRecentConversations(10)
        if (!rows.length) {
            return await sendAraRep(m, "Belum ada riwayat sesi percakapan Antigravity yang tersimpan.")
        }
        const lines = rows.map((r, i) => {
            const isCurrent = r.conversation_id === state.conversationId
            const badge = isCurrent ? " ✅ *[AKTIF]*" : ""
            const title = r.title || "(Tanpa Judul)"
            return `${i + 1}. *${title}*${badge}\n   ID: \`${r.conversation_id.slice(0, 8)}\` • ${r.step_count} steps`
        })
        return await sendAraRep(
            m,
            `DAFTAR SESI ANTIGRAVITY\n${LINE}\n` +
            `${lines.join("\n\n")}\n${LINE}\n` +
            `Ketik *ara -r <nomor>* untuk pindah ke sesi tersebut, atau *ara reset* untuk sesi baru.`
        )
    }

    // ===== SWITCH AKUN (`ara switch <no/email>` / `ara pindah <no/email>`) =====
    if (sub === "switch" || sub === "pindah" || sub === "gantiakun") {
        if (!restText) {
            const accounts = getConnectedAccounts()
            if (!accounts.length) {
                return await sendAraRep(m, "belum ada akun antigravity yang tersimpan di brankas sayangg 🥺\nketik *ara login* buat nambah akun yaa!")
            }
            const list = accounts.map(a => {
                const badge = a.isActive ? " ✅ *(aktif)*" : ""
                return `${a.index}. *${a.email}*${badge}\n   auth: ${a.authMethod} • expiry: ${a.expiry}`
            }).join("\n\n")
            return await sendAraRep(
                m,
                `✨ *daftar brankas akun agy* ✨\n${LINE}\n` +
                `${list}\n${LINE}\n` +
                `ketik *ara switch <nomor/email>* buat beralih akun yaaa cutie! 💋`
            )
        }

        const res = switchAccount(restText)
        if (!res.ok) {
            return await sendAraRep(m, `❌ ${res.message}`)
        }
        if (res.alreadyActive) {
            return await sendAraRep(m, `✨ akun *${res.target.email}* emang lagi aktif kok sayangg! siap dipakeee hehe~ 🍼💕`)
        }
        return await sendAraRep(
            m,
            `✨ *berhasil beralih akun!* ✨\n${LINE}\n` +
            `• email aktif : *${res.target.email}*\n` +
            `• metode auth : ${res.target.authMethod}\n` +
            `• kadaluarsa  : ${res.target.expiry}\n${LINE}\n` +
            `sekarang ara udah pakai akun ini yaaa sayangg! cup muachhh~ 💋💕`
        )
    }

    // ===== HAPUS AKUN DARI BRANKAS (`ara delakun <no/email>` / `ara hapusakun <no/email>`) =====
    if (sub === "delakun" || sub === "hapusakun" || sub === "rmakun") {
        if (!restText) {
            return await sendAraRep(m, "masukin nomor atau email akun yang mau dihapus yaa sayangg!\ncontoh: *ara delakun 2*")
        }
        const res = removeAccountFromVault(restText)
        if (!res.ok) {
            return await sendAraRep(m, `❌ ${res.message}`)
        }
        return await sendAraRep(
            m,
            `🗑️ *akun berhasil dihapus dari brankas!*\n${LINE}\n` +
            `• email : *${res.target.email}*\n${LINE}\n` +
            `akunnya udah dikeluarin dari brankas yaa bestie~ 🌸`
        )
    }

    // ===== CEK AKUN & STATUS (`ara akun` / `ara status` / `ara info` / `ara akuns`) =====
    if (sub === "akun" || sub === "account" || sub === "akuns" || sub === "accounts" || sub === "status" || sub === "info" || sub === "whoami") {
        const firstArg = (restText.split(/\s+/)[0] || "").toLowerCase()
        const targetArg = restText.slice(firstArg.length).trim()

        if (firstArg === "switch" || firstArg === "pindah" || firstArg === "ganti") {
            if (!targetArg) {
                return await sendAraRep(m, "ketik nomor atau email akun yang mau dipilih yaa sayangg!\ncontoh: *ara akun switch 2*")
            }
            const res = switchAccount(targetArg)
            if (!res.ok) return await sendAraRep(m, `❌ ${res.message}`)
            if (res.alreadyActive) {
                return await sendAraRep(m, `✨ akun *${res.target.email}* emang lagi aktif kok sayangg! siap dipakeee hehe~ 🍼💕`)
            }
            return await sendAraRep(
                m,
                `✨ *berhasil beralih akun!* ✨\n${LINE}\n` +
                `• email aktif : *${res.target.email}*\n` +
                `• metode auth : ${res.target.authMethod}\n` +
                `• kadaluarsa  : ${res.target.expiry}\n${LINE}\n` +
                `sekarang ara udah pakai akun ini yaaa sayangg! cup muachhh~ 💋💕`
            )
        }

        if (firstArg === "del" || firstArg === "delete" || firstArg === "hapus" || firstArg === "rm") {
            if (!targetArg) {
                return await sendAraRep(m, "masukin nomor atau email akun yang mau dihapus yaa sayangg!\ncontoh: *ara akun del 2*")
            }
            const res = removeAccountFromVault(targetArg)
            if (!res.ok) return await sendAraRep(m, `❌ ${res.message}`)
            return await sendAraRep(
                m,
                `🗑️ *akun berhasil dihapus dari brankas!*\n${LINE}\n` +
                `• email : *${res.target.email}*\n${LINE}\n` +
                `akunnya udah dikeluarin dari brankas yaa bestie~ 🌸`
            )
        }

        const acc = getAccountInfo()
        const settings = getSettings()
        const summary = getConversationSummary(state.conversationId)
        const accounts = getConnectedAccounts()

        let version = "-"
        let remoteStatus = "-"
        try {
            const { stdout } = await execFileAsync(AGY_BIN, ["--version"])
            version = stdout.trim()
        } catch {}
        try {
            const { stdout } = await execFileAsync(AGY_BIN, ["remote-control", "status"])
            const firstLine = stdout.trim().split("\n")[0] || "-"
            remoteStatus = firstLine.replace(/^Daemon status:\s*/i, "")
        } catch {}

        const workspaces = Array.isArray(settings.trustedWorkspaces) && settings.trustedWorkspaces.length
            ? settings.trustedWorkspaces.join(", ")
            : "-"

        let agentStatus = "Idle"
        const activeProc = runningProcesses.get(user)
        if (activeProc && !activeProc.killed) {
            const elapsedSec = Math.floor((Date.now() - (activeProc.startedAt || Date.now())) / 1000)
            const preview = activeProc.promptPreview ? ` (${activeProc.promptPreview})` : ""
            agentStatus = `Running (${elapsedSec}s)${preview}`
        }

        const loginStatus = acc.loggedIn ? "Connected" : "Disconnected"
        const sessionLabel = state.conversationId
            ? `${state.conversationId.slice(0, 8)}${summary?.title ? ` · ${summary.title}` : ""}`
            : "None"

        const accountsVaultText = accounts.length
            ? accounts.map(a => `  ${a.index}. ${a.email}${a.isActive ? " (Active)" : ""}`).join("\n")
            : "  No saved accounts"

        const statusFooterText =
            `Antigravity Status\n\n` +
            `Agent: ${agentStatus}\n` +
            `Auth: ${loginStatus} (${acc.authMethod || "consumer"})\n` +
            `Account: ${acc.email || "-"}\n` +
            `Token expiry: ${acc.expiry || "-"}${acc.isExpired && acc.hasRefreshToken ? " (Auto-refresh)" : ""}\n` +
            `CLI version: v${version}\n` +
            `Remote daemon: ${remoteStatus}\n` +
            `Workspaces: ${workspaces}\n\n` +
            `Saved Accounts (${accounts.length})\n` +
            `${accountsVaultText}\n\n` +
            `Session Config\n` +
            `Model: ${state.model}\n` +
            `Effort: ${state.effort}\n` +
            `Mode: ${state.mode}\n` +
            `Session: ${sessionLabel}`

        const pfx = ctx.prefix || "."
        const accountRows = accounts.map(a => ({
            title: `${a.isActive ? "• " : ""}${a.email}`,
            description: a.isActive ? "Active account" : "Switch to this account",
            id: `${pfx}ara switch ${a.email}`
        }))

        const sections = [
            {
                title: "Accounts",
                rows: [
                    ...accountRows,
                    {
                        title: "Add account",
                        description: "Sign in with a new Google OAuth account",
                        id: `${pfx}ara login`
                    }
                ]
            },
            {
                title: "Quick Actions",
                rows: [
                    {
                        title: "Check quota",
                        description: "View real-time model usage limits",
                        id: `${pfx}ara kuota`
                    },
                    {
                        title: "Switch model",
                        description: "Select active AI model",
                        id: `${pfx}ara model`
                    },
                    {
                        title: "New session",
                        description: "Reset and start a fresh conversation",
                        id: `${pfx}ara reset`
                    },
                    {
                        title: "Session history",
                        description: "View recent conversation sessions",
                        id: `${pfx}ara sesi`
                    },
                    {
                        title: "Stop process",
                        description: "Abort currently running agent task",
                        id: `${pfx}ara stop`
                    },
                    {
                        title: "Export session",
                        description: "Save active conversation as JSON file",
                        id: `${pfx}ara export`
                    }
                ]
            }
        ]

        let sentInteractive = false
        try {
            const im = new InteractiveMessage(sock)
            im.setFooter(statusFooterText)
            im.addButtonSingleSelect("Manage", sections)
            im.setButtonLimit(1, {
                buttonTitle: "Manage",
                listTitle: "Antigravity Menu"
            })
            const res = await im.sendTo(jid, { quoted: m })
            if (res) trackMsgId(typeof res === "string" ? res : res.key?.id)
            sentInteractive = true
        } catch (err) {
            console.warn("[ara status] interactive failed, fallback to plain text:", err.message)
        }

        if (!sentInteractive) {
            return await sendAraRep(m, statusFooterText)
        }
        return
    }

    // ===== CEK KUOTA AGY (`ara kuota` / `ara kouta` / `ara quota` / `ara usage` / `ara limit`) =====
    if (sub === "kuota" || sub === "kouta" || sub === "quota" || sub === "usage" || sub === "limit") {
        const acc = getAccountInfo()
        if (!acc.loggedIn) {
            return await sendAraRep(m, "❌ Akun Antigravity belum login. Ketik *ara login* terlebih dahulu.")
        }

        const statusMsgId = await sendAraRep(m, "⏳ Mengambil informasi kuota Antigravity real-time...")
        const quotaList = await fetchAgyQuota()

        if (!quotaList || !quotaList.length) {
            return await editAraRep(ctx, statusMsgId, "❌ Gagal mengambil data kuota dari Antigravity CLI.")
        }

        const itemsText = quotaList.map((q) => {
            const bar = makeQuotaBar(q.remaining)
            const resetLabel = formatWibDate(q.resetTime)
            return (
                `• *${q.category}* — ${q.limitType}\n` +
                `  ${bar} *${q.remaining}*\n` +
                `  _Reset: ${resetLabel}_`
            )
        }).join("\n\n")

        const reply =
            `📊 *KUOTA ANTIGRAVITY (AGY)*\n${LINE}\n` +
            `• Akun  : ${acc.email || "-"}\n` +
            `• Model : ${state.model}\n\n` +
            `${itemsText}\n${LINE}\n` +
            `_Data diperbarui langsung dari cloud server Antigravity._`

        return await editAraRep(ctx, statusMsgId, reply)
    }

    // ===== LOGIN OAUTH (`ara login`) =====
    if (sub === "login" || sub === "auth") {
        const statusMsgId = await sendAraRep(m, "oauth no jikkou: meminta link login Google OAuth...")
        const res = await startOAuthLoginFlow(ctx)
        if (!res.ok) {
            return await editAraRep(ctx, statusMsgId, `❌ Gagal memulai login: ${res.error}`)
        }
        if (pendingLogin) {
            pendingLogin.loginMsgId = statusMsgId
        }
        return await editAraRep(
            ctx,
            statusMsgId,
            `🔑 *LINK LOGIN ANTIGRAVITY*\n${LINE}\n` +
            `Klik link di bawah ini untuk login dengan akun Google:\n\n` +
            `${res.url}\n\n` +
            `${LINE}\n` +
            `*Cara Menyelesaikan Login (Batas 60 detik):*\n` +
            `1. Buka link di atas dan login ke akun Google kamu.\n` +
            `2. Salin *kode otorisasi* (atau URL callback) yang muncul.\n` +
            `3. *Reply* pesan ini langsung dengan kode/URL tersebut, atau ketik:\n` +
            `   *ara code <kode_otorisasi>*\n\n` +
            `_🛡️ Pesan ini akan otomatis dihapus jika kedaluwarsa (60d) atau setelah kode dikonfirmasi demi keamanan._`
        )
    }

    // ===== SUBMIT KODE OAUTH (`ara code <kode>`) =====
    if (sub === "code" || sub === "kode" || sub === "verify") {
        const codeInput = restText || stripBotHeader(q?.text || "")
        if (!codeInput) {
            return await sendAraRep(m, "❌ Masukkan kode otorisasi. Contoh: *ara code 4/0A...*")
        }
        const statusMsgId = await sendAraRep(m, "oauth no jikkou: verifikasi kode...")
        const res = await submitOAuthCode(codeInput)
        await editAraRep(ctx, statusMsgId, res.message)
        return
    }

    // ===== LOGOUT (`ara logout`) =====
    if (sub === "logout") {
        cleanupPendingLogin()
        if (!fs.existsSync(OAUTH_TOKEN_FILE)) {
            return await sendAraRep(m, "Akun sudah dalam keadaan logout.")
        }
        const prev = getAccountInfo()
        try {
            store.__activeAccountEmail = ""
            saveStore()
            fs.copyFileSync(OAUTH_TOKEN_FILE, `${OAUTH_TOKEN_FILE}.bak`)
            fs.rmSync(OAUTH_TOKEN_FILE, { force: true })
        } catch (e) {
            return await sendAraRep(m, `❌ Gagal logout: ${e.message}`)
        }
        return await sendAraRep(
            m,
            `✅ *LOGOUT BERHASIL*\n${LINE}\n` +
            `Akun *${prev.email || "-"}* telah diputuskan.\n` +
            `Ketik *ara login* jika ingin menghubungkan akun kembali.`
        )
    }

    // ===== MODEL MANAGEMENT (`ara model [nama/nomor]`) =====
    if (sub === "model" || sub === "models") {
        if (!restText) {
            const activeInfo = resolveModelInfo(state.model) || { id: state.model, label: state.model }
            const footerText =
                `Antigravity Model\n\n` +
                `Active: ${activeInfo.label}\n` +
                `Model ID: ${activeInfo.id}\n\n` +
                `Select a model below or run ara model <name>.`

            const pfx = ctx.prefix || "."
            const toRow = (mod) => ({
                title: `${mod.id === state.model ? "• " : ""}${mod.label}`,
                description: mod.id,
                id: `${pfx}ara model ${mod.id}`
            })

            const sections = [
                {
                    title: "Gemini 4 Hydrogen",
                    rows: AVAILABLE_MODELS.filter(mod => mod.id.startsWith("gemini-4-hydrogen")).map(toRow)
                },
                {
                    title: "Gemini 3.8 Flash",
                    rows: AVAILABLE_MODELS.filter(mod => mod.id.startsWith("gemini-3.8-flash")).map(toRow)
                },
                {
                    title: "Claude 4.6 Thinking",
                    rows: AVAILABLE_MODELS.filter(mod => mod.id.startsWith("claude-")).map(toRow)
                },
                {
                    title: "Open Source",
                    rows: AVAILABLE_MODELS.filter(mod => mod.id.startsWith("gpt-")).map(toRow)
                }
            ].filter(s => s.rows.length > 0)

            let sentInteractive = false
            try {
                const im = new InteractiveMessage(sock)
                im.setFooter(footerText)
                im.addButtonSingleSelect("Select model", sections)
                im.setButtonLimit(1, {
                    buttonTitle: "Select model",
                    listTitle: "Available Models"
                })
                const res = await im.sendTo(jid, { quoted: m })
                if (res) trackMsgId(typeof res === "string" ? res : res.key?.id)
                sentInteractive = true
            } catch {}

            if (!sentInteractive) {
                const compactList = AVAILABLE_MODELS.map((mod, idx) => {
                    const mark = mod.id === state.model ? " (Active)" : ""
                    return `${idx + 1}. ${mod.id}${mark}`
                }).join("\n")
                return await sendAraRep(m, `${footerText}\n\n${compactList}`)
            }
            return
        }

        const isQuestion = /\?|apa|kenapa|gimana|bagaimana|maksud|fungsi|focus|fokus/i.test(restText)
        const idx = Number(restText)
        let chosen = null
        if (Number.isInteger(idx) && idx >= 1 && idx <= AVAILABLE_MODELS.length) {
            chosen = AVAILABLE_MODELS[idx - 1]
        } else {
            chosen = resolveModelInfo(restText)
        }

        if (!chosen) {
            if (isQuestion) {
                return await executeAgyTurn(ctx, raw, quotedText)
            }
            return await sendAraRep(
                m,
                `❌ Model *${restText}* tidak ditemukan di daftar model yang didukung.\n` +
                `Ketik *${ctx.prefix || "."}ara model* untuk melihat daftar model yang tersedia yaa.`
            )
        }

        const applied = setActiveModelEverywhere(chosen.id)
        state.model = applied.id
        saveStore()
        return await sendAraRep(
            m,
            `✅ Model aktif diubah ke:\n*${applied.label}* (\`${applied.id}\`)`
        )
    }

    // ===== EFFORT MANAGEMENT (`ara effort [level]`) =====
    if (sub === "effort") {
        if (!restText) {
            return await sendAraRep(
                m,
                `EFFORT LEVEL\n${LINE}\n` +
                `Effort aktif: *${state.effort}*\n` +
                `Pilihan: ${VALID_EFFORTS.map(e => (e === state.effort ? `*${e}* ✅` : e)).join(" | ")}\n\n` +
                `Contoh: *ara effort high*`
            )
        }
        const lvl = restText.toLowerCase()
        if (!VALID_EFFORTS.includes(lvl)) {
            return await sendAraRep(m, `❌ Effort tidak valid. Pilihan: ${VALID_EFFORTS.join(", ")}`)
        }
        state.effort = lvl
        saveStore()
        return await sendAraRep(m, `✅ Reasoning effort diubah ke: *${lvl}*`)
    }

    // ===== MODE MANAGEMENT (`ara mode [auto|accept-edits|plan]`) =====
    if (sub === "mode") {
        if (!restText) {
            return await sendAraRep(
                m,
                `EXECUTION MODE\n${LINE}\n` +
                `Mode aktif: *${state.mode}*\n` +
                `Pilihan: ${VALID_MODES.map(e => (e === state.mode ? `*${e}* ✅` : e)).join(" | ")}\n\n` +
                `Contoh: *ara mode plan*`
            )
        }
        const mName = restText.toLowerCase()
        if (!VALID_MODES.includes(mName)) {
            return await sendAraRep(m, `❌ Mode tidak valid. Pilihan: ${VALID_MODES.join(", ")}`)
        }
        state.mode = mName
        saveStore()
        return await sendAraRep(m, `✅ Mode eksekusi diubah ke: *${mName}*`)
    }

    // ===== RESPON MODE (`ara respon [vn|teks|both]`) =====
    if (sub === "respon" || sub === "response" || sub === "mode-respon") {
        const choice = restText.toLowerCase()
        if (choice === "vn" || choice === "voicenote" || choice === "suara") {
            state.responseMode = "vn"
            saveStore()
            return await sendAraRep(
                m,
                `🎙️ *MODE RESPON DIUBAH KE VOICE NOTE (VN)*\n${LINE}\n` +
                `Mulai sekarang Ara bakal selalu bales obrolan pakai suara anime tsundere yaaa sayangg! muwaaahhh~ 🍼💕`
            )
        }
        if (choice === "teks" || choice === "text" || choice === "chat") {
            state.responseMode = "teks"
            saveStore()
            return await sendAraRep(
                m,
                `💬 *MODE RESPON DIUBAH KE TEKS BIASA*\n${LINE}\n` +
                `Ara bakal bales obrolan pakai teks chat biasa yaaa cutie~ 🌸`
            )
        }
        if (choice === "both" || choice === "semua" || choice === "keduanya") {
            state.responseMode = "both"
            saveStore()
            return await sendAraRep(
                m,
                `✨ *MODE RESPON DIUBAH KE TEKS + VN*\n${LINE}\n` +
                `Ara bakal bales pakai teks chat lengkap sama voice note tsundere sekaligus! slayyy~ 💅💕`
            )
        }

        const currentLabel = state.responseMode === "vn" ? "Voice note" : (state.responseMode === "both" ? "Text and voice note" : "Text only")
        const footerText =
            `Response Mode\n\n` +
            `Active: ${currentLabel}\n\n` +
            `Select how responses should be delivered below.`

        const pfx = ctx.prefix || "."
        const sections = [
            {
                title: "Delivery Options",
                rows: [
                    {
                        title: `${state.responseMode === "teks" ? "• " : ""}Text only`,
                        description: "Reply with standard text messages",
                        id: `${pfx}ara respon teks`
                    },
                    {
                        title: `${state.responseMode === "vn" ? "• " : ""}Voice note`,
                        description: "Reply with audio voice notes",
                        id: `${pfx}ara respon vn`
                    },
                    {
                        title: `${state.responseMode === "both" ? "• " : ""}Text and voice note`,
                        description: "Reply with both text and voice note",
                        id: `${pfx}ara respon both`
                    }
                ]
            }
        ]

        let sentInteractive = false
        try {
            const im = new InteractiveMessage(sock)
            im.setFooter(footerText)
            im.addButtonSingleSelect("Select mode", sections)
            im.setButtonLimit(1, {
                buttonTitle: "Select mode",
                listTitle: "Response Mode"
            })
            const res = await im.sendTo(jid, { quoted: m })
            if (res) trackMsgId(typeof res === "string" ? res : res.key?.id)
            sentInteractive = true
        } catch (err) {
            console.warn("[ara respon] interactive failed, fallback:", err.message)
        }

        if (!sentInteractive) {
            return await sendAraRep(
                m,
                `${footerText}\n\n` +
                `• ${pfx}ara respon teks — Text only\n` +
                `• ${pfx}ara respon vn — Voice note\n` +
                `• ${pfx}ara respon both — Text and voice note`
            )
        }
        return
    }

    // ===== REMOTE-CONTROL MANAGEMENT (`ara remote [status|start|stop]`) =====
    if (sub === "remote" || sub === "remote-control") {
        const action = (rest[0] || "status").toLowerCase()
        if (!["status", "start", "stop"].includes(action)) {
            return await sendAraRep(m, "Gunakan: *ara remote status*, *ara remote start*, atau *ara remote stop*")
        }
        try {
            const { stdout, stderr } = await execFileAsync(AGY_BIN, ["remote-control", action], { timeout: 15000 })
            const out = (stdout || stderr || "✅ Selesai.").trim()
            return await sendAraRep(m, `REMOTE CONTROL (${action.toUpperCase()})\n${LINE}\n${out}`)
        } catch (e) {
            return await sendAraRep(m, `❌ Gagal menjalankan remote-control ${action}:\n${e.stderr || e.message}`)
        }
    }

    // ===== MCP MANAGEMENT (`ara mcp [list|add|remove|enable|disable]`) =====
    if (sub === "mcp") {
        const mcpArgs = rest.length ? ["mcp", ...rest] : ["mcp", "list"]
        try {
            const { stdout, stderr } = await execFileAsync(AGY_BIN, mcpArgs, { timeout: 15000 })
            return await sendAraRep(m, `AGY MCP\n${LINE}\n${(stdout || stderr || "✅ Selesai.").trim()}`)
        } catch (e) {
            return await sendAraRep(m, `❌ Error MCP:\n${(e.stderr || e.message).trim()}`)
        }
    }

    // ===== PLUGIN AGY MANAGEMENT (`ara plugin [list|install|uninstall|enable|disable]`) =====
    if (sub === "plugin" || sub === "plugins") {
        const pluginArgs = rest.length ? ["plugin", ...rest] : ["plugin", "list"]
        try {
            const { stdout, stderr } = await execFileAsync(AGY_BIN, pluginArgs, { timeout: 20000 })
            return await sendAraRep(m, `AGY PLUGINS\n${LINE}\n${(stdout || stderr || "✅ Selesai.").trim()}`)
        } catch (e) {
            return await sendAraRep(m, `❌ Error Plugin AGY:\n${(e.stderr || e.message).trim()}`)
        }
    }

    // ===== WORKSPACE MANAGEMENT (`ara workspace [list|add <dir>|del <dir>]`) =====
    if (sub === "workspace" || sub === "workspaces") {
        const settings = getSettings()
        const list = Array.isArray(settings.trustedWorkspaces) ? settings.trustedWorkspaces : []
        const action = (rest[0] || "list").toLowerCase()
        const targetDir = rest.slice(1).join(" ").trim()

        if (action === "add" && targetDir) {
            const resolved = path.resolve(targetDir)
            if (!list.includes(resolved)) list.push(resolved)
            settings.trustedWorkspaces = list
            saveSettings(settings)
            return await sendAraRep(m, `✅ Workspace ditambahkan: \`${resolved}\``)
        }
        if ((action === "del" || action === "rm" || action === "remove") && targetDir) {
            const resolved = path.resolve(targetDir)
            settings.trustedWorkspaces = list.filter(w => w !== resolved && w !== targetDir)
            saveSettings(settings)
            return await sendAraRep(m, `✅ Workspace dihapus: \`${targetDir}\``)
        }

        return await sendAraRep(
            m,
            `TRUSTED WORKSPACES\n${LINE}\n` +
            (list.length ? list.map((w, i) => `${i + 1}. \`${w}\``).join("\n") : "Belum ada workspace.") +
            `\n${LINE}\n` +
            `• ara workspace add <path>\n• ara workspace del <path>`
        )
    }

    // ===== EKSEKUSI PROMPT KE ANTIGRAVITY =====
    if (!raw && !quotedText && !hasMedia) {
        if (!ctx.command?.toLowerCase().startsWith("kalian")) {
            return await sendAgyMenu(ctx)
        }
    }

    const defaultPrompt = hasMedia
        ? "Tolong baca/lihat dan analisis lampiran file atau gambar ini."
        : ctx.command?.toLowerCase().startsWith("kalian")
            ? "Kado memanggil 'kalian' (kamu dan putrimu Miechi/Miechyy). Sapa Kado bersama Miechyy."
            : "Tolong analisis atau tanggapi pesan yang di-reply ini."
    await executeAgyTurn(ctx, raw || defaultPrompt, quotedText)
}

// Tetap export askAra sebagai kompatibilitas jika dipanggil dari tempat lain
async function askAra(ctx, userText) {
    const { m, jid } = ctx
    const sender = m.sender
    const data = araManager.get(jid, sender)
    if (!data || !data.active) return

    try {
        const firstTurn = !data.geminiSession
        const prompt = firstTurn
            ? `Mulai sekarang kamu berperan sebagai "${data.name}". ${data.persona}\n\nBalas dengan gaya itu secara konsisten di seluruh percakapan ini, singkat dan natural kayak chat beneran.\n\nPesan dari lawan bicara: ${userText}`
            : userText

        const { response, session } = await askGemini(prompt, data.geminiSession)
        araManager.set(jid, sender, { geminiSession: session })
        await sendAraRep(m, fmt(response))
        await sendAraSticker(ctx, response)
    } catch (e) {
        await sendAraRep(m, `❌ ${data.name} lagi error: ${e.message}`)
    }
}

/**
 * @type {PluginType}
 */
const plugin = {
    run,
    name: "arashi-agy",
    commands: ["ara", "arashi", "agy", "ra", "ai", "kalian", "kalian,"],
    categories: ["ai", "owner"],
    description: "Perintah & kontrol penuh Antigravity (Arashi) via WhatsApp beserta manajemen sesi dan akun",
    hidden: true
}

plugin.config = {
    bypassPrefix: true,
    ownerOnly: true,
    hidden: true
}

plugin.handleReply = handleAraReply
plugin.isAraMessage = isAraMessage

plugin.meta = {
    filename: "ara.js",
    version: "2.0.0",
    author: "Kado",
    note: "Integrasi Antigravity CLI (Arashi/Ara) dengan dukungan reply-trigger, sesi ala gemini.js, cek akun, dan OAuth login via WA",
    path: "ai"
}

export { askAra }
export default plugin
