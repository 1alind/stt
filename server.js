const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { spawn } = require("child_process");
const { pipeline } = require("stream/promises");
const { Readable, Transform } = require("stream");
const Busboy = require("busboy");

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, "public");
const DATA = path.join(ROOT, "data");
const UPLOADS = path.join(DATA, "uploads");
const OUTPUTS = path.join(DATA, "srt");
const AUDIO = path.join(DATA, "audio");
const WHISPER = process.env.WHISPER_BIN || path.join(os.homedir(), "stt", "whisper.cpp", "build", "bin", "whisper-cli");
const MODEL = process.env.WHISPER_MODEL || path.join(os.homedir(), "stt", "whisper.cpp", "models", "ggml-small.en.bin");
const PORT = Number(process.env.STT_PORT || 8787);
const THREADS = String(process.env.STT_THREADS || 2);
const WEBHOOK_FILE = path.join(os.homedir(), ".config", "stt", "discord-webhook");
const HF_TOKEN_FILE = path.join(os.homedir(), ".config", "stt", "huggingface-token");
const MAX_FILE = 1024 * 1024 * 1024;
const jobs = new Map();
const imports = new Map();
const queue = [];
let activeJob = false;

for (const dir of [UPLOADS, OUTPUTS, AUDIO]) fs.mkdirSync(dir, { recursive: true });

function saveDiscordWebhook(value) {
  const webhook = String(value || "").trim();
  let parsed;
  try { parsed = new URL(webhook); } catch { throw new Error("Enter a valid Discord webhook URL."); }
  if (parsed.protocol !== "https:" || !["discord.com", "discordapp.com"].includes(parsed.hostname) || !/^\/api\/webhooks\/\d+\/[^/]+$/.test(parsed.pathname)) {
    throw new Error("That does not look like a valid Discord webhook URL.");
  }
  fs.mkdirSync(path.dirname(WEBHOOK_FILE), { recursive: true });
  fs.writeFileSync(WEBHOOK_FILE, webhook + "\n", { mode: 0o600 });
  try { fs.chmodSync(WEBHOOK_FILE, 0o600); } catch {}
}
function saveHuggingFaceToken(value) {
  const token = String(value || "").trim();
  if (!/^hf_[A-Za-z0-9]{20,}$/.test(token)) throw new Error("Enter a valid Hugging Face access token.");
  fs.mkdirSync(path.dirname(HF_TOKEN_FILE), { recursive: true });
  fs.writeFileSync(HF_TOKEN_FILE, token + "\n", { mode: 0o600 });
  try { fs.chmodSync(HF_TOKEN_FILE, 0o600); } catch {}
}
async function uploadSrtToHuggingFace(srtPath, filename) {
  let token = "";
  try { token = fs.readFileSync(HF_TOKEN_FILE, "utf8").trim(); } catch {}
  if (!token) return "not configured";
  const safeFile = path.basename(filename);
  const content = fs.readFileSync(srtPath).toString("base64");
  const payload = [
    { key: "header", value: { summary: "Add transcript " + safeFile, description: "" } },
    { key: "file", value: { content, path: "original_audio/" + safeFile, encoding: "base64" } }
  ].map(item => JSON.stringify(item)).join("\n") + "\n";
  const response = await fetch("https://huggingface.co/api/datasets/nobies/myaudio/commit/main", {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + token,
      "Content-Type": "application/x-ndjson",
      "X-Repo-Commit-Message": "Add transcript " + safeFile
    },
    body: payload
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 500);
    throw new Error("Hugging Face commit failed: HTTP " + response.status + (detail ? " · " + detail : ""));
  }
  return "uploaded";
}
function json(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data));
}
function safeName(name) {
  return path.basename(name || "audio.mp3").replace(/[^a-zA-Z0-9._ -]/g, "_").replace(/\s+/g, "_").replace(/\.mp3$/i, "").slice(0, 100) || "audio";
}
function uniqueBase(name) {
  const base = safeName(name);
  let candidate = base, n = 2;
  while (fs.existsSync(path.join(OUTPUTS, candidate + ".srt")) || fs.existsSync(path.join(AUDIO, candidate + ".mp3"))) candidate = base + "_" + n++;
  return candidate;
}
function listFiles() {
  return fs.readdirSync(OUTPUTS).filter(n => n.toLowerCase().endsWith(".srt")).map(name => {
    const file = path.join(OUTPUTS, name);
    const stat = fs.statSync(file);
    const base = name.slice(0, -4);
    const audioName = base + ".mp3";
    const audioExists = fs.existsSync(path.join(AUDIO, audioName));
    return {
      name,
      size: stat.size,
      modified: stat.mtime.toISOString(),
      url: "/download/" + encodeURIComponent(name),
      audioUrl: audioExists ? "/audio/" + encodeURIComponent(audioName) : null,
      text: fs.readFileSync(file, "utf8")
    };
  }).sort((a, b) => b.modified.localeCompare(a.modified));
}
function deleteHistory(name, res) {
  const decoded = path.basename(decodeURIComponent(name));
  if (!decoded.toLowerCase().endsWith(".srt") || decoded !== name) return json(res, 400, { error: "Invalid transcript name." });
  const srtPath = path.join(OUTPUTS, decoded);
  if (!fs.existsSync(srtPath)) return json(res, 404, { error: "Transcript not found." });
  const audioPath = path.join(AUDIO, decoded.slice(0, -4) + ".mp3");
  try {
    fs.rmSync(srtPath, { force: true });
    fs.rmSync(audioPath, { force: true });
    json(res, 200, { ok: true });
  } catch (err) {
    json(res, 500, { error: "Could not delete history: " + err.message });
  }
}
function sendStatic(req, res) {
  const pathname = new URL(req.url, "http://localhost").pathname;
  const file = pathname === "/" ? "index.html" : pathname.slice(1);
  const full = path.resolve(PUBLIC, file);
  if (!full.startsWith(PUBLIC + path.sep) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
    res.writeHead(404); return res.end("Not found");
  }
  const type = full.endsWith(".html") ? "text/html; charset=utf-8" : full.endsWith(".css") ? "text/css; charset=utf-8" : "application/octet-stream";
  res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-cache" });
  fs.createReadStream(full).pipe(res);
}
function serveAudio(req, res, name) {
  const file = path.join(AUDIO, name);
  if (!name.toLowerCase().endsWith(".mp3") || !fs.existsSync(file)) {
    res.writeHead(404); return res.end("Audio not found");
  }
  const size = fs.statSync(file).size;
  const range = req.headers.range;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match) { res.writeHead(416, { "Content-Range": "bytes */" + size }); return res.end(); }
    const start = match[1] ? Number(match[1]) : 0;
    const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
    if (start > end || start >= size) { res.writeHead(416, { "Content-Range": "bytes */" + size }); return res.end(); }
    res.writeHead(206, { "Content-Type": "audio/mpeg", "Accept-Ranges": "bytes", "Content-Range": "bytes " + start + "-" + end + "/" + size, "Content-Length": end - start + 1 });
    return fs.createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { "Content-Type": "audio/mpeg", "Content-Length": size, "Accept-Ranges": "bytes" });
  fs.createReadStream(file).pipe(res);
}
async function notifyDiscordFile(job, ok) {
  let webhook = "";
  try { webhook = fs.readFileSync(WEBHOOK_FILE, "utf8").trim(); } catch {}
  if (!webhook) return;
  const content = [
    ok ? "✅ **Transcription completed**" : "❌ **Transcription failed**",
    "**File:** " + (job.originalName || job.name || "Unknown"),
    ok ? "**SRT:** " + (job.file || "Created") : "**Error:** " + String(job.error || "Unknown error").slice(0, 700),
    job.hfUpload ? "**Hugging Face:** " + job.hfUpload : ""
  ].filter(Boolean).join("\n");
  try {
    const response = await fetch(webhook, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: content.slice(0, 1900), allowed_mentions: { parse: [] } })
    });
    if (!response.ok) console.error("Discord file notification failed:", response.status, (await response.text()).slice(0, 300));
    else console.log("Discord file notification sent:", job.originalName || job.name);
  } catch (err) { console.error("Discord file notification error:", err.message); }
}
async function notifyDiscord(batch) {
  let webhook = "";
  try { webhook = fs.readFileSync(WEBHOOK_FILE, "utf8").trim(); } catch {}
  if (!webhook) { console.log("Discord notification skipped: webhook is not configured."); return; }
  const lines = [
    "🎙️ **STT batch finished**",
    "✅ Transcribed: " + batch.done,
    "⏭️ Skipped (already existed): " + batch.skipped.length,
    "❌ Failed: " + (batch.failed + batch.rejected.length)
  ];
  if (batch.skipped.length) lines.push("", "**Skipped:**", ...batch.skipped.slice(0, 12).map(x => "• " + x.name));
  if (batch.failedNames.length || batch.rejected.length) lines.push("", "**Failed:**", ...batch.failedNames.concat(batch.rejected.map(x => x.name)).slice(0, 12).map(x => "• " + x));
  const content = lines.join("\n").slice(0, 1900);
  try {
    const response = await fetch(webhook, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content, allowed_mentions: { parse: [] } })
    });
    if (!response.ok) console.error("Discord webhook failed:", response.status, (await response.text()).slice(0, 300));
    else console.log("Discord batch notification sent.");
  } catch (err) { console.error("Discord webhook error:", err.message); }
}
function finishBatchJob(job, ok) {
  const batch = job.batch;
  if (!batch) return;
  notifyDiscordFile(job, ok);
  if (ok) batch.done++;
  else { batch.failed++; batch.failedNames.push(job.originalName || job.name); }
  if (batch.task) {
    batch.task.transcribed = batch.done;
    batch.task.transcriptionFailed = batch.failed;
    if (batch.done + batch.failed === batch.total) batch.task.status = "completed";
  }
  if (batch.done + batch.failed === batch.total) notifyDiscord(batch);
}
function finishQueueItem(job, ok) {
  finishBatchJob(job, ok);
  activeJob = false;
  pumpQueue();
}
function pumpQueue() {
  if (activeJob || !queue.length) return;
  activeJob = true;
  const item = queue.shift();
  item.job.status = "processing";
  startJob(item.job, item.audioPath, item.outputBase);
}
function enqueueJob(job, audioPath, outputBase) {
  queue.push({ job, audioPath, outputBase });
  pumpQueue();
}
function startJob(job, audioPath, outputBase) {
  const args = ["-m", MODEL, "-f", audioPath, "-osrt", "-of", outputBase, "-l", "en", "-t", THREADS, "-pp"];
  let stderr = "";
  let settled = false;
  let child;
  try { child = spawn(WHISPER, args, { stdio: ["ignore", "ignore", "pipe"] }); }
  catch (err) { job.status = "error"; job.error = "Could not start whisper-cli: " + err.message; finishQueueItem(job, false); return; }
  child.stderr.on("data", chunk => {
    stderr = (stderr + chunk.toString()).slice(-12000);
    const matches = [...stderr.matchAll(/progress\s*=\s*(\d{1,3})%/gi)];
    if (matches.length) job.progress = Math.max(job.progress, Math.min(99, Number(matches[matches.length - 1][1])));
  });
  child.on("error", err => {
    if (settled) return;
    settled = true; job.status = "error"; job.error = "Could not start whisper-cli: " + err.message;
    fs.rmSync(audioPath, { force: true }); finishQueueItem(job, false);
  });
  child.on("close", async code => {
    if (settled) return;
    settled = true;
    const srtPath = outputBase + ".srt";
    if (code !== 0 || !fs.existsSync(srtPath)) {
      job.status = "error"; job.error = "Transcription failed. " + (stderr.trim().slice(-1800) || "whisper-cli exited with code " + code);
      fs.rmSync(audioPath, { force: true }); finishQueueItem(job, false); return;
    }
    job.progress = 100;
    job.file = path.basename(srtPath);
    job.url = "/download/" + encodeURIComponent(job.file);
    job.audioUrl = "/audio/" + encodeURIComponent(path.basename(audioPath));
    job.text = fs.readFileSync(srtPath, "utf8");
    job.hfUpload = "uploading…";
    try { job.hfUpload = await uploadSrtToHuggingFace(srtPath, job.file); }
    catch (err) { job.hfUpload = "failed: " + String(err.message || err).slice(0, 400); console.error(job.hfUpload); }
    job.status = "done";
    finishQueueItem(job, true);
  });
}
function uploadBatch(req, res) {
  let bb;
  try { bb = Busboy({ headers: req.headers, limits: { files: 15, fileSize: MAX_FILE } }); }
  catch { return json(res, 400, { error: "Send up to 15 MP3 files using multipart/form-data." }); }
  const pending = [], accepted = [], skipped = [], rejected = [], reserved = new Set();
  let fileCount = 0, tooMany = false;
  bb.on("file", (field, stream, info) => {
    fileCount++;
    const originalName = info.filename || "audio.mp3";
    if (field !== "files" && field !== "file") { stream.resume(); return; }
    if (!/\.mp3$/i.test(originalName)) { rejected.push({ name: originalName, reason: "Only MP3 files are supported." }); stream.resume(); return; }
    const base = safeName(originalName), key = base.toLowerCase();
    const srtExists = fs.readdirSync(OUTPUTS).some(n => n.toLowerCase() === (base + ".srt").toLowerCase());
    const audioExists = fs.readdirSync(AUDIO).some(n => n.toLowerCase() === (base + ".mp3").toLowerCase());
    if (srtExists || audioExists || reserved.has(key)) {
      skipped.push({ name: originalName, reason: srtExists ? "Transcript already exists." : "Already uploaded or duplicated in this batch." });
      stream.resume(); return;
    }
    reserved.add(key);
    const tempPath = path.join(UPLOADS, Date.now() + "-" + crypto.randomBytes(6).toString("hex") + ".mp3");
    const out = fs.createWriteStream(tempPath);
    const entry = { originalName, base, tempPath, tooLarge: false, error: null };
    stream.on("limit", () => { entry.tooLarge = true; });
    out.on("error", err => { entry.error = err.message; });
    const done = new Promise(resolve => out.on("close", resolve));
    stream.pipe(out);
    pending.push(done.then(() => accepted.push(entry)));
  });
  bb.on("filesLimit", () => { tooMany = true; });
  bb.on("error", err => { if (!res.headersSent) json(res, 400, { error: err.message }); });
  bb.on("finish", async () => {
    await Promise.all(pending);
    if (res.headersSent) return;
    if (tooMany) {
      for (const item of accepted) fs.rmSync(item.tempPath, { force: true });
      return json(res, 413, { error: "Maximum 15 MP3 files per batch." });
    }
    if (!fileCount) return json(res, 400, { error: "No files received." });
    const queued = [];
    const batch = { total: 0, done: 0, failed: 0, failedNames: [], skipped, rejected };
    for (const item of accepted) {
      if (item.tooLarge || item.error || !fs.existsSync(item.tempPath)) {
        fs.rmSync(item.tempPath, { force: true });
        rejected.push({ name: item.originalName, reason: item.tooLarge ? "File exceeds the 1 GB limit." : item.error || "Upload failed." });
        continue;
      }
      const audioPath = path.join(AUDIO, item.base + ".mp3");
      const outputBase = path.join(OUTPUTS, item.base);
      try { fs.renameSync(item.tempPath, audioPath); }
      catch (err) { fs.rmSync(item.tempPath, { force: true }); rejected.push({ name: item.originalName, reason: err.message }); continue; }
      const job = { id: crypto.randomUUID(), name: item.base, originalName: item.originalName, status: "queued", progress: 0, error: null, file: null, url: null, audioUrl: null, text: "", batch };
      jobs.set(job.id, job);
      queued.push({ id: job.id, name: item.originalName, status: "queued" });
      queue.push({ job, audioPath, outputBase });
    }
    batch.total = queued.length;
    pumpQueue();
    json(res, 202, { queued, skipped, rejected, queueLength: queue.length + (activeJob ? 1 : 0) });
    if (!batch.total) notifyDiscord(batch);
  });
  req.pipe(bb);
}
async function listHuggingFaceAudio() {
  let next = "https://huggingface.co/api/datasets/nobies/myaudio/tree/main/original_audio?recursive=true&expand=false&limit=1000";
  const files = [];
  const seen = new Set();
  while (next) {
    if (seen.has(next)) throw new Error("Hugging Face returned a repeated pagination link.");
    seen.add(next);
    const response = await fetch(next, { headers: { "User-Agent": "STT-Termux/1.0" } });
    if (!response.ok) throw new Error("Hugging Face file listing failed: HTTP " + response.status);
    const entries = await response.json();
    if (!Array.isArray(entries)) throw new Error("Unexpected Hugging Face file listing response.");
    for (const entry of entries) {
      if (entry.type === "file" && /\.mp3$/i.test(entry.path || "")) files.push(entry);
    }
    const link = response.headers.get("link") || "";
    const match = link.match(/<([^>]+)>;\s*rel="next"/i);
    next = match ? new URL(match[1], next).href : "";
  }
  return files;
}
async function downloadHuggingFaceFile(entry, destination) {
  const url = "https://huggingface.co/datasets/nobies/myaudio/resolve/main/" + entry.path.split("/").map(encodeURIComponent).join("/") + "?download=true";
  const response = await fetch(url, { redirect: "follow", headers: { "User-Agent": "STT-Termux/1.0" } });
  if (!response.ok || !response.body) throw new Error("Download failed: HTTP " + response.status);
  const declared = Number(response.headers.get("content-length") || 0);
  if (declared > MAX_FILE) { await response.body.cancel(); throw new Error("File exceeds the 1 GB limit."); }
  let received = 0;
  const limiter = new Transform({
    transform(chunk, encoding, callback) {
      received += chunk.length;
      if (received > MAX_FILE) callback(new Error("File exceeds the 1 GB limit."));
      else callback(null, chunk);
    }
  });
  await pipeline(Readable.fromWeb(response.body), limiter, fs.createWriteStream(destination));
  if (!received) throw new Error("Downloaded file is empty.");
}
async function runHuggingFaceImport(task) {
  task.status = "listing";
  try {
    const remoteFiles = await listHuggingFaceAudio();
    task.total = remoteFiles.length;
    const candidates = [], reserved = new Set();
    for (const entry of remoteFiles) {
      const originalName = path.basename(entry.path);
      const base = safeName(originalName), key = base.toLowerCase();
      const srtExists = fs.existsSync(path.join(OUTPUTS, base + ".srt"));
      const audioExists = fs.existsSync(path.join(AUDIO, base + ".mp3"));
      if (srtExists || reserved.has(key)) {
        task.skipped.push({ name: originalName, reason: srtExists ? "Transcript already exists." : "Duplicate filename in Hugging Face dataset." });
        continue;
      }
      reserved.add(key);
      candidates.push({ entry, originalName, base, existingAudio: audioExists });
    }
    task.candidates = candidates.length;
    const queuedItems = [], batch = { total: 0, done: 0, failed: 0, failedNames: [], skipped: task.skipped, rejected: [], task };
    for (let i = 0; i < candidates.length; i++) {
      const item = candidates[i];
      task.current = item.originalName;
      task.status = "downloading";
      const audioPath = path.join(AUDIO, item.base + ".mp3");
      const tempPath = path.join(UPLOADS, "hf-" + crypto.randomBytes(10).toString("hex") + ".mp3");
      try {
        if (!item.existingAudio) {
          await downloadHuggingFaceFile(item.entry, tempPath);
          fs.renameSync(tempPath, audioPath);
          task.downloaded++;
        }
        const outputBase = path.join(OUTPUTS, item.base);
        const job = { id: crypto.randomUUID(), name: item.base, originalName: item.originalName, status: "queued", progress: 0, error: null, file: null, url: null, audioUrl: null, text: "", batch };
        jobs.set(job.id, job);
        queuedItems.push({ job, audioPath, outputBase });
      } catch (err) {
        fs.rmSync(tempPath, { force: true });
        task.failed.push({ name: item.originalName, reason: err.message });
        batch.rejected.push({ name: item.originalName, reason: err.message });
      }
      task.processed = i + 1;
    }
    batch.total = queuedItems.length;
    task.queued = queuedItems.length;
    for (const item of queuedItems) queue.push(item);
    task.status = queuedItems.length ? "queued" : "completed";
    task.current = "";
    pumpQueue();
    if (!batch.total) notifyDiscord(batch);
  } catch (err) {
    task.status = "error";
    task.error = err.message || "Hugging Face import failed.";
  }
}
function startHuggingFaceImport(req, res) {
  const task = { id: crypto.randomUUID(), status: "starting", total: 0, candidates: 0, processed: 0, downloaded: 0, queued: 0, transcribed: 0, transcriptionFailed: 0, skipped: [], failed: [], current: "", error: null };
  imports.set(task.id, task);
  json(res, 202, { importId: task.id });
  runHuggingFaceImport(task);
}
function transcribe(req, res) {
  let bb;
  try { bb = Busboy({ headers: req.headers, limits: { files: 1, fileSize: MAX_FILE } }); }
  catch { return json(res, 400, { error: "Send one MP3 file using multipart/form-data." }); }
  let inputPath = "", originalName = "", tooLarge = false, fileSeen = false, writeError = null;
  let writePromise = Promise.resolve();
  bb.on("file", (field, stream, info) => {
    if (field !== "file" || fileSeen) { stream.resume(); return; }
    fileSeen = true; originalName = info.filename || "audio.mp3";
    if (!/\.mp3$/i.test(originalName)) { writeError = "Only MP3 files are supported."; stream.resume(); return; }
    inputPath = path.join(UPLOADS, Date.now() + "-" + Math.random().toString(36).slice(2) + ".mp3");
    const out = fs.createWriteStream(inputPath);
    stream.on("limit", () => { tooLarge = true; });
    writePromise = new Promise(resolve => { out.on("finish", resolve); out.on("error", err => { writeError = err.message; resolve(); }); });
    stream.pipe(out);
  });
  bb.on("error", err => { if (!res.headersSent) json(res, 400, { error: err.message }); });
  bb.on("finish", async () => {
    try { await writePromise; } catch (err) { writeError = err.message; }
    if (res.headersSent) return;
    if (!fileSeen) return json(res, 400, { error: "No MP3 file received." });
    if (tooLarge || writeError) {
      if (inputPath) fs.rmSync(inputPath, { force: true });
      return json(res, tooLarge ? 413 : 400, { error: tooLarge ? "File exceeds the 1 GB upload limit." : writeError });
    }
    if (!inputPath || !fs.existsSync(inputPath)) return json(res, 400, { error: "The uploaded file could not be saved." });
    if (!fs.existsSync(WHISPER)) { fs.rmSync(inputPath, { force: true }); return json(res, 500, { error: "whisper-cli not found. Run install.sh first." }); }
    if (!fs.existsSync(MODEL)) { fs.rmSync(inputPath, { force: true }); return json(res, 500, { error: "English small model not found. Run bash install.sh first." }); }
    const base = uniqueBase(originalName), audioPath = path.join(AUDIO, base + ".mp3"), outputBase = path.join(OUTPUTS, base);
    try { fs.renameSync(inputPath, audioPath); }
    catch (err) { fs.rmSync(inputPath, { force: true }); return json(res, 500, { error: "Could not keep uploaded audio for playback: " + err.message }); }
    const job = { id: crypto.randomUUID(), name: base, status: "processing", progress: 0, error: null, file: null, url: null, audioUrl: null, text: "" };
    jobs.set(job.id, job); json(res, 202, { jobId: job.id }); enqueueJob(job, audioPath, outputBase);
  });
  req.pipe(bb);
}
const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (req.method === "GET" && url.pathname === "/api/settings/huggingface") {
    let configured = false;
    try { configured = !!fs.readFileSync(HF_TOKEN_FILE, "utf8").trim(); } catch {}
    return json(res, 200, { configured });
  }
  if (req.method === "POST" && url.pathname === "/api/settings/huggingface") {
    let body = "";
    req.on("data", chunk => { body += chunk; if (body.length > 8192) req.destroy(); });
    req.on("end", () => {
      try {
        const data = JSON.parse(body || "{}");
        saveHuggingFaceToken(data.token);
        json(res, 200, { ok: true, configured: true });
      } catch (err) { json(res, 400, { error: err.message || "Could not save Hugging Face token." }); }
    });
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/settings/discord") {
    let configured = false;
    try { configured = !!fs.readFileSync(WEBHOOK_FILE, "utf8").trim(); } catch {}
    return json(res, 200, { configured });
  }
  if (req.method === "POST" && url.pathname === "/api/settings/discord") {
    let body = "";
    req.on("data", chunk => { body += chunk; if (body.length > 8192) req.destroy(); });
    req.on("end", () => {
      try {
        const data = JSON.parse(body || "{}");
        saveDiscordWebhook(data.webhook);
        json(res, 200, { ok: true, configured: true });
      } catch (err) { json(res, 400, { error: err.message || "Could not save webhook." }); }
    });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/import/huggingface") return startHuggingFaceImport(req, res);
  if (req.method === "GET" && url.pathname.startsWith("/api/import/huggingface/")) {
    const task = imports.get(url.pathname.slice("/api/import/huggingface/".length));
    if (!task) return json(res, 404, { error: "Import not found." });
    return json(res, 200, task);
  }
  if (req.method === "GET" && url.pathname === "/api/files") return json(res, 200, { files: listFiles() });
  if (req.method === "POST" && url.pathname === "/api/transcribe") return transcribe(req, res);
  if (req.method === "POST" && url.pathname === "/api/batch") return uploadBatch(req, res);
  if (req.method === "DELETE" && url.pathname.startsWith("/api/files/")) return deleteHistory(url.pathname.slice("/api/files/".length), res);
  if (req.method === "GET" && url.pathname.startsWith("/api/jobs/")) {
    const job = jobs.get(url.pathname.slice("/api/jobs/".length));
    if (!job) return json(res, 404, { error: "Job not found." });
    return json(res, 200, job);
  }
  if (req.method === "GET" && url.pathname.startsWith("/download/")) {
    const name = path.basename(decodeURIComponent(url.pathname.slice("/download/".length)));
    if (!name.toLowerCase().endsWith(".srt")) { res.writeHead(400); return res.end("Invalid file"); }
    const file = path.join(OUTPUTS, name);
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end("File not found"); }
    res.writeHead(200, { "Content-Type": "application/x-subrip; charset=utf-8", "Content-Length": fs.statSync(file).size, "Content-Disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(name) });
    return fs.createReadStream(file).pipe(res);
  }
  if (req.method === "GET" && url.pathname.startsWith("/audio/")) {
    const name = path.basename(decodeURIComponent(url.pathname.slice("/audio/".length)));
    return serveAudio(req, res, name);
  }
  if (req.method === "GET") return sendStatic(req, res);
  res.writeHead(405); res.end("Method not allowed");
});
server.listen(PORT, "0.0.0.0", () => {
  console.log("\nSTT is running:");
  console.log("  This device: http://127.0.0.1:" + PORT);
  for (const [name, entries] of Object.entries(os.networkInterfaces())) {
    for (const item of entries || []) if (item.family === "IPv4" && !item.internal) console.log("  Wi-Fi/LAN:  http://" + item.address + ":" + PORT);
  }
  console.log("\nModel: Whisper small.en | CPU threads: " + THREADS);
  console.log("Keep Termux open while transcribing. Press Ctrl+C to stop.\n");
});
