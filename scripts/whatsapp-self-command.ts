#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import { timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { approvalCommand, decideApproval } from "../src/bots/approvals.ts";
import { approvalsDir, botMention, loadBot } from "../src/bots/bot.ts";
import { runBotAsync } from "../src/bots/execute.ts";
import { replyText } from "../src/bots/inbox.ts";

const MESSAGE_DB = process.env.NAKATA_WA_MESSAGE_DB ?? "/Users/macmini/Projects/whatsapp-mcp/whatsapp-bridge/store/messages.db";
const DEVICE_DB = process.env.NAKATA_WA_DEVICE_DB ?? "/Users/macmini/Projects/whatsapp-mcp/whatsapp-bridge/store/whatsapp.db";
const API = process.env.NAKATA_WA_API ?? "http://127.0.0.1:8090/api/send";
const DOWNLOAD_API = process.env.NAKATA_WA_DOWNLOAD_API ?? "http://127.0.0.1:8090/api/download";
const BRIDGE_TOKEN_FILE = process.env.WHATSAPP_BRIDGE_TOKEN_FILE ?? "/Users/macmini/.nakata/whatsapp-bridge.token";

function bridgeAuthHeaders(): Record<string, string> {
  const direct = (process.env.WHATSAPP_BRIDGE_TOKEN ?? process.env.NAKATA_WA_BRIDGE_TOKEN ?? "").trim();
  if (direct) return { authorization: `Bearer ${direct}` };
  try {
    const tok = readFileSync(BRIDGE_TOKEN_FILE, "utf8").trim();
    if (tok) return { authorization: `Bearer ${tok}` };
  } catch {}
  return {};
}
// whisper.cpp server (launchd com.nakata.whisper) — sesli mesajı metne çevirir.
const WHISPER_API = process.env.NAKATA_WA_WHISPER_API ?? "http://127.0.0.1:2022/inference";
const VOICE_LANG = process.env.NAKATA_WA_VOICE_LANG ?? "tr";
// launchd altında PATH boş olabildiği için tam yol verilebilir.
const FFMPEG = process.env.NAKATA_WA_FFMPEG ?? "ffmpeg";
const NAKATA = process.env.NAKATA_WA_BIN ?? "/Users/macmini/bin/nakata";
process.env.NAKATA_BIN ??= NAKATA;
const CWD = process.env.NAKATA_WA_CWD ?? "/Users/macmini/Projects/svelka-work";
const STATE = process.env.NAKATA_WA_COMMAND_STATE ?? "/Users/macmini/.nakata/whatsapp-command/state.json";
const POLL_MS = Number(process.env.NAKATA_WA_COMMAND_POLL_MS ?? 1200);
const TURN_TIMEOUT_MS = Number(process.env.NAKATA_WA_COMMAND_TIMEOUT_MS ?? 1_200_000);
const PROFILE = process.env.NAKATA_WA_PROFILE ?? "wa";
// Boş bırakılırsa profil ayarı geçerlidir; doluysa çalışan model sabitlenir.
const MODEL = process.env.NAKATA_WA_MODEL ?? "";
// Güvenlik: varsayılan olarak bypassPermissions KAPALI; açıkça izin verilmedikçe default modda çalışır.
const PERMISSION_MODE = process.env.NAKATA_WA_PERMISSION_MODE?.trim() || "default";
const COMMAND_PIN_FILE = process.env.NAKATA_WA_COMMAND_PIN_FILE ?? "/Users/macmini/.nakata/whatsapp-command.pin";
const PREFIX = "[Nakata]";
const RESET_COMMANDS = new Set(["/new", "/reset", "nakata reset", "nakata new"]);

function loadCommandPin(): string {
  const direct = (process.env.NAKATA_WA_COMMAND_PIN ?? "").trim();
  if (direct) return direct;
  try {
    return readFileSync(COMMAND_PIN_FILE, "utf8").trim();
  } catch {
    return "";
  }
}

// Fail-closed PIN doğrulaması: WhatsApp hesabı ele geçirilse bile PIN olmadan komut çalıştırılamaz.
// Kullanım: "<PIN> <komut>" — PIN eşleşmezse sessizce yok sayılır.
function stripValidPin(raw: string): string | null {
  const expected = loadCommandPin();
  if (!expected) return null;
  const trimmed = raw.trim();
  const sep = trimmed.search(/\s/);
  if (sep <= 0) return null;
  const given = trimmed.slice(0, sep);
  const rest = trimmed.slice(sep).trim();
  if (!rest) return null;
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  return rest;
}

interface State {
  lastRowId: number;
  // SQLite rowid yeniden kullanılabilir (satır silinirse max+1'e döner).
  // İşlenen son mesajların kimlikleri tutulur ki cursor geriye düşse bile
  // aynı mesaj iki kez yanıtlanmasın, yenisi de kaçmasın.
  seenIds?: string[];
  sessionId?: string;
}

interface Row {
  rowid: number;
  id: string;
  chat_jid: string;
  content: string | null;
  media_type: string | null;
}

const VOICE_TYPES = new Set(["audio", "ptt", "voice"]);
const FILE_TYPES = new Set(["image", "document"]);

// whisper.cpp yalnızca 16 kHz PCM WAV çözer; WhatsApp sesi Ogg/Opus gelir.
function toWhisperWav(input: string): string {
  const dir = join("/tmp", "nakata-wa-voice");
  mkdirSync(dir, { recursive: true });
  const out = join(dir, `${basename(input).replace(/\.[^.]+$/, "")}.wav`);
  if (existsSync(out)) return out;
  const ff = Bun.spawnSync([
    FFMPEG, "-y", "-loglevel", "error", "-i", input,
    "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", out,
  ]);
  if (ff.exitCode !== 0) {
    throw new Error(`ffmpeg ses dönüşümü başarısız: ${(ff.stderr?.toString() ?? "").slice(0, 200)}`);
  }
  return out;
}

// Telefondan gönderilen her girdi aynı yoldan geçsin diye ses burada metne döner.
// Medya (id, chat_jid) çiftiyle saklanır; indirme yanıt adresiyle değil,
// mesajın geldiği gerçek sohbetle çağrılmalı.
async function downloadMedia(row: Row): Promise<string> {
  const download = await fetch(DOWNLOAD_API, {
    method: "POST",
    headers: { "content-type": "application/json", ...bridgeAuthHeaders() },
    body: JSON.stringify({ chat_jid: row.chat_jid, message_id: row.id }),
  });
  const downloadBody = await download.text();
  if (!download.ok) throw new Error(`medya indirilemedi HTTP ${download.status}: ${downloadBody.slice(0, 200)}`);
  let media: { success?: boolean; path?: string; message?: string };
  try { media = JSON.parse(downloadBody); } catch { throw new Error("medya indirme yanıtı geçersiz JSON"); }
  if (media.success !== true || !media.path) throw new Error(media.message || "medya indirilemedi");
  return media.path;
}

async function voiceToText(row: Row): Promise<string> {
  const path = await downloadMedia(row);

  const form = new FormData();
  form.set("file", Bun.file(toWhisperWav(path)), "voice.wav");
  form.set("response_format", "json");
  form.set("temperature", "0");
  form.set("language", VOICE_LANG);
  const heard = await fetch(WHISPER_API, { method: "POST", body: form });
  const heardBody = await heard.text();
  if (!heard.ok) throw new Error(`whisper HTTP ${heard.status}: ${heardBody.slice(0, 200)}`);
  let parsed: { text?: string };
  try { parsed = JSON.parse(heardBody); } catch { throw new Error("whisper yanıtı geçersiz JSON"); }
  return (parsed.text ?? "").trim();
}

function loadState(): State | null {
  try {
    const parsed = JSON.parse(readFileSync(STATE, "utf8")) as Partial<State>;
    if (Number.isSafeInteger(parsed.lastRowId) && (parsed.lastRowId ?? -1) >= 0) {
      return {
        lastRowId: parsed.lastRowId as number,
        ...(Array.isArray(parsed.seenIds) ? { seenIds: parsed.seenIds.filter((id): id is string => typeof id === "string") } : {}),
        ...(typeof parsed.sessionId === "string" && parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
      };
    }
  } catch {}
  return null;
}

function saveState(state: State): void {
  mkdirSync(dirname(STATE), { recursive: true });
  const tmp = `${STATE}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  Bun.spawnSync(["/bin/mv", "-f", tmp, STATE]);
}

// WhatsApp kendi sohbetini Ekim 2025'te LID adresine taşıdı; eski kayıtlar PN'de.
// Gelen kutusu iki adresi de dinler, yanıt güncel olana (LID) gider.
function selfChatJids(): { read: string[]; reply: string } {
  const db = new Database(DEVICE_DB, { readonly: true });
  try {
    const row = db.query("SELECT jid FROM whatsmeow_device LIMIT 1").get() as { jid?: string } | null;
    if (!row?.jid) throw new Error("WhatsApp bridge has no device jid");
    const phone = row.jid.split("@")[0].split(":")[0];
    if (!phone) throw new Error("invalid WhatsApp device jid");
    const map = db.query("SELECT lid FROM whatsmeow_lid_map WHERE pn = ? LIMIT 1").get(phone) as { lid?: string } | null;
    const pn = `${phone}@s.whatsapp.net`;
    const lid = map?.lid ? `${map.lid}@lid` : null;
    return { read: lid ? [lid, pn] : [pn], reply: lid ?? pn };
  } finally {
    db.close();
  }
}

async function sendText(recipient: string, text: string): Promise<void> {
  const response = await fetch(API, {
    method: "POST",
    headers: { "content-type": "application/json", ...bridgeAuthHeaders() },
    body: JSON.stringify({ recipient, message: text }),
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`WhatsApp send failed HTTP ${response.status}: ${body.slice(0, 300)}`);
  let parsed: { success?: boolean; message?: string };
  try { parsed = JSON.parse(body); } catch { throw new Error("WhatsApp send returned invalid JSON"); }
  if (parsed.success !== true) throw new Error(parsed.message || "WhatsApp send failed");
}

function chunks(text: string, max = 3400): string[] {
  const clean = text.trim();
  if (!clean) return [];
  const out: string[] = [];
  let rest = clean;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < Math.floor(max * 0.6)) cut = rest.lastIndexOf(" ", max);
    if (cut < Math.floor(max * 0.6)) cut = max;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

async function sendReply(recipient: string, text: string): Promise<void> {
  for (const part of chunks(text)) {
    await sendText(recipient, `${PREFIX}\n${part}`);
  }
}

async function drain(stream: ReadableStream<Uint8Array>, onLine?: (line: string) => void): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let all = "";
  let carry = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = decoder.decode(value, { stream: true });
    all += chunk;
    carry += chunk;
    const lines = carry.split("\n");
    carry = lines.pop() ?? "";
    for (const line of lines) onLine?.(line);
  }
  if (carry) onLine?.(carry);
  return all;
}

async function runTurn(prompt: string, sessionId: string | undefined, recipient: string): Promise<{ result: string; sessionId?: string }> {
  const args = ["--profile", PROFILE, "--permission-mode", PERMISSION_MODE, "--output-format", "json", "-p", prompt];
  if (MODEL) args.push("--model", MODEL);
  if (sessionId) args.push("--resume", sessionId);

  const proc = Bun.spawn([NAKATA, ...args], {
    cwd: CWD,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, SVELKA_CHANNEL_GATEWAY_CHILD: "1" },
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { proc.kill(); } catch {}
    setTimeout(() => { try { proc.kill(9); } catch {} }, 2000).unref?.();
  }, TURN_TIMEOUT_MS);

  const counts = new Map<string, number>();
  let progressSent = 0;
  const progress = setInterval(() => {
    if (counts.size === 0 || progressSent >= 6) return;
    const summary = [...counts.entries()].map(([name, n]) => n > 1 ? `${name}×${n}` : name).join(", ");
    counts.clear();
    progressSent++;
    void sendText(recipient, `${PREFIX} ⏳ ${summary}`).catch((err) => console.error(String(err)));
  }, 25_000);

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    drain(proc.stderr, (line) => {
      const m = /^\[tool\] (\w+)\(/.exec(line);
      if (m) counts.set(m[1], (counts.get(m[1]) ?? 0) + 1);
    }),
    proc.exited,
  ]);
  clearTimeout(timer);
  clearInterval(progress);

  if (timedOut) throw new Error("Nakata turn timed out");
  const line = stdout.trim().split("\n").filter(Boolean).at(-1);
  if (!line) throw new Error(`Nakata returned no JSON (exit ${exitCode}): ${stderr.slice(-500)}`);

  let parsed: { is_error?: boolean; result?: unknown; session_id?: unknown };
  try { parsed = JSON.parse(line); }
  catch { throw new Error(`Nakata returned invalid JSON (exit ${exitCode})`); }

  const result = typeof parsed.result === "string" ? parsed.result : JSON.stringify(parsed.result ?? "");
  if (exitCode !== 0 || parsed.is_error === true) {
    throw new Error(result || stderr.slice(-800) || `Nakata exited ${exitCode}`);
  }
  return {
    result,
    ...(typeof parsed.session_id === "string" && parsed.session_id ? { sessionId: parsed.session_id } : {}),
  };
}

// The Go bridge writes this DB continuously (journal_mode=delete), so a plain
// read can hit SQLITE_BUSY. A daemon must wait it out, never die on it.
function openMessageDb(): Database {
  const db = new Database(MESSAGE_DB, { readonly: true });
  db.exec("PRAGMA busy_timeout = 5000");
  return db;
}

let messageDb = openMessageDb();

function readWithRetry<T>(read: (db: Database) => T, attempts = 5): T | null {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return read(messageDb);
    } catch (err) {
      const busy = /SQLITE_BUSY|database is locked/i.test(String(err));
      if (!busy) throw err;
      if (attempt === attempts - 1) {
        console.error(`whatsapp-command: message db busy, retrying after reopen: ${String(err)}`);
        try { messageDb.close(); } catch {}
        messageDb = openMessageDb();
        return null;
      }
      Bun.sleepSync(400 * (attempt + 1));
    }
  }
  return null;
}

const { read: readJids, reply: recipient } = selfChatJids();
const jidPlaceholders = readJids.map(() => "?").join(",");
const maxRow = (): number => {
  const row = readWithRetry((db) =>
    db.query(`SELECT COALESCE(MAX(rowid), 0) AS n FROM messages WHERE chat_jid IN (${jidPlaceholders})`).get(...readJids) as { n: number },
  );
  return Number(row?.n || 0);
};

// İki kopya daemon aynı satırı iki kez yanıtlar; tek örnek kilidi şart.
const lockFile = join(dirname(STATE), "whatsapp-command.pid");
function claimSingleton(): void {
  mkdirSync(dirname(lockFile), { recursive: true });
  try {
    const existing = Number(readFileSync(lockFile, "utf8").trim());
    if (existing && existing !== process.pid) {
      try {
        process.kill(existing, 0);
        console.log(`whatsapp-command: already running as pid ${existing}, exiting`);
        process.exit(0);
      } catch {}
    }
  } catch {}
  writeFileSync(lockFile, String(process.pid));
}

claimSingleton();

let state = loadState();
if (!state) {
  state = { lastRowId: maxRow() };
  saveState(state);
  console.log(`whatsapp-command: initialized at row ${state.lastRowId}`);
}

console.log("whatsapp-command: ready");

// Cursor'ın geri kayabileceği durumları yakalamak için geriye dönük tarama penceresi.
const REWIND = 400;
const SEEN_LIMIT = 600;

while (true) {
  // One transient failure (db busy, bridge restarting, agent crash) must never
  // kill the daemon: launchd restarting it loses in-flight context every time.
  let rows: Row[] = [];
  try {
    rows = readWithRetry((db) =>
      db.query(
        "SELECT m.rowid,m.id,m.chat_jid,m.content,m.media_type FROM messages m WHERE m.chat_jid IN (SELECT value FROM json_each(?)) AND m.rowid > ? AND m.is_from_me = 1 ORDER BY m.rowid ASC LIMIT 40",
      ).all(JSON.stringify(readJids), Math.max(0, state.lastRowId - REWIND)) as Row[],
    ) ?? [];
  } catch (err) {
    console.error(`whatsapp-command: poll failed: ${err instanceof Error ? err.message : String(err)}`);
    await Bun.sleep(POLL_MS);
    continue;
  }

  const seen = new Set(state.seenIds ?? []);
  rows = rows.filter((row) => !seen.has(row.id));

  for (const row of rows) {
    state.lastRowId = Math.max(state.lastRowId, row.rowid);
    state.seenIds = [...(state.seenIds ?? []), row.id].slice(-SEEN_LIMIT);
    saveState(state); // at-most-once: checkpoint before any agent side effects

    let text = row.content?.trim() ?? "";
    if (row.media_type && row.media_type !== "") {
      if (VOICE_TYPES.has(row.media_type)) {
        try {
          text = await voiceToText(row);
          console.log(`whatsapp-command: voice row=${row.rowid} chars=${text.length}`);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.error(`whatsapp-command: voice failed: ${message}`);
          await sendText(recipient, `${PREFIX} 🎙️ ${message.slice(0, 400)}`).catch(() => {});
          continue;
        }
        if (!text) {
          await sendText(recipient, `${PREFIX} 🎙️ Sesi çözemedim, tekrar dener misin?`).catch(() => {});
          continue;
        }
      } else if (FILE_TYPES.has(row.media_type)) {
        // Resim/belge indirilip yolu prompt'a eklenir; tur onu Read ile açar.
        let path: string;
        try {
          path = await downloadMedia(row);
          console.log(`whatsapp-command: file row=${row.rowid} type=${row.media_type} path=${path}`);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.error(`whatsapp-command: file failed: ${message}`);
          await sendText(recipient, `${PREFIX} 📎 ${message.slice(0, 400)}`).catch(() => {});
          continue;
        }
        const caption = text || "Gönderdiğim dosyaya bak.";
        text = `${caption}\n\n[WhatsApp eki: ${path} (${row.media_type}) — içeriğini Read aracıyla aç ve buna göre yanıtla.]`;
      } else {
        await sendText(recipient, `${PREFIX} Bu dosya türünü (${row.media_type}) henüz okuyamıyorum.`).catch(() => {});
        continue;
      }
    }
    if (!text || text.startsWith(PREFIX)) continue;

    // PIN kilidi: geçerli PIN öneki olmayan tüm mesajlar (ekler/sesler dahil) sessizce yok sayılır.
    const verifiedText = stripValidPin(text);
    if (!verifiedText) {
      console.error(`whatsapp-command: ignored row=${row.rowid} (missing or invalid PIN)`);
      continue;
    }
    text = verifiedText;

    if (RESET_COMMANDS.has(text.toLowerCase())) {
      delete state.sessionId;
      saveState(state);
      await sendText(recipient, `${PREFIX} Yeni oturum başlatıldı.`).catch(() => {});
      continue;
    }

    // "onay <id>" / "ret <id>": decide a bot's waiting action from the phone.
    const decision = approvalCommand(text);
    if (decision) {
      const done = decideApproval(approvalsDir(), decision.id, decision.decision, "whatsapp", decision.note);
      const outcome = decision.decision === "approve" ? "onaylandı" : "reddedildi";
      await sendText(recipient, `${PREFIX} ${done ? `✓ ${decision.id} ${outcome}` : `${decision.id} bekleyen bir onay değil (zaten karar verilmiş ya da süresi dolmuş)`}`).catch(() => {});
      continue;
    }

    const mention = botMention(text);
    const bot = mention ? loadBot(mention.name) : null;
    if (mention && bot) {
      console.log(`whatsapp-command: bot=${bot.name} row=${row.rowid}`);
      // Not awaited: a bot may stop for approval, and the "onay <id>" that
      // unblocks it arrives through this same loop. Its approval requests
      // come to this chat (from: whatsapp:<jid>), its answer when it is done.
      void runBotAsync(bot, mention.message, { from: `whatsapp:${recipient}` })
        .then((output) => sendReply(recipient, replyText(output)))
        .catch((err) => console.error(`whatsapp-command: bot reply failed: ${err instanceof Error ? err.message : String(err)}`));
      continue;
    }

    console.log(`whatsapp-command: turn row=${row.rowid}`);
    try {
      const turn = await runTurn(text, state.sessionId, recipient);
      if (turn.sessionId) {
        state.sessionId = turn.sessionId;
        saveState(state);
      }
      if (turn.result.trim()) await sendReply(recipient, turn.result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`whatsapp-command: turn failed: ${message}`);
      await sendText(recipient, `${PREFIX} ❌ ${message.slice(0, 1200)}`).catch(() => {});
    }
  }

  await Bun.sleep(POLL_MS);
}
