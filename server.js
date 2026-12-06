const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { spawn } = require("child_process");
const Busboy = require("busboy");

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, "public");
const DATA = path.join(ROOT, "data");
const UPLOADS = path.join(DATA, "uploads");
const OUTPUTS = path.join(DATA, "srt");
const AUDIO = path.join(DATA, "audio");
const WHISPER = process.env.WHISPER_BIN || path.join(os.homedir(), "stt", "whisper.cpp", "build", "bin", "whisper-cli");
const MODEL = process.env.WHISPER_MODEL || path.join(os.homedir(), "stt", "whisper.cpp", "models", "ggml-medium.en.bin");
const PORT = Number(process.env.STT_PORT || 8787);
const THREADS = String(process.env.STT_THREADS || 2);
const MAX_FILE = 1024 * 1024 * 1024;
const jobs = new Map();

for (const dir of [UPLOADS, OUTPUTS, AUDIO]) fs.mkdirSync(dir, { recursive: true });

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
function startJob(job, audioPath, outputBase) {
  const args = ["-m", MODEL, "-f", audioPath, "-osrt", "-of", outputBase, "-l", "en", "-t", THREADS, "-pp"];
  let stderr = "";
  let settled = false;
  let child;
  try { child = spawn(WHISPER, args, { stdio: ["ignore", "ignore", "pipe"] }); }
  catch (err) { job.status = "error"; job.error = "Could not start whisper-cli: " + err.message; return; }
  child.stderr.on("data", chunk => {
    stderr = (stderr + chunk.toString()).slice(-12000);
    const matches = [...stderr.matchAll(/progress\s*=\s*(\d{1,3})%/gi)];
    if (matches.length) job.progress = Math.max(job.progress, Math.min(99, Number(matches[matches.length - 1][1])));
  });
  child.on("error", err => {
    if (settled) return;
    settled = true; job.status = "error"; job.error = "Could not start whisper-cli: " + err.message;
    fs.rmSync(audioPath, { force: true });
  });
  child.on("close", code => {
    if (settled) return;
    settled = true;
    const srtPath = outputBase + ".srt";
    if (code !== 0 || !fs.existsSync(srtPath)) {
      job.status = "error"; job.error = "Transcription failed. " + (stderr.trim().slice(-1800) || "whisper-cli exited with code " + code);
      fs.rmSync(audioPath, { force: true }); return;
    }
    job.progress = 100; job.status = "done"; job.file = path.basename(srtPath);
    job.url = "/download/" + encodeURIComponent(job.file);
    job.audioUrl = "/audio/" + encodeURIComponent(path.basename(audioPath));
    job.text = fs.readFileSync(srtPath, "utf8");
  });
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
    if (!fs.existsSync(MODEL)) { fs.rmSync(inputPath, { force: true }); return json(res, 500, { error: "English medium model not found. Run bash install.sh first." }); }
    const base = uniqueBase(originalName), audioPath = path.join(AUDIO, base + ".mp3"), outputBase = path.join(OUTPUTS, base);
    try { fs.renameSync(inputPath, audioPath); }
    catch (err) { fs.rmSync(inputPath, { force: true }); return json(res, 500, { error: "Could not keep uploaded audio for playback: " + err.message }); }
    const job = { id: crypto.randomUUID(), name: base, status: "processing", progress: 0, error: null, file: null, url: null, audioUrl: null, text: "" };
    jobs.set(job.id, job); json(res, 202, { jobId: job.id }); startJob(job, audioPath, outputBase);
  });
  req.pipe(bb);
}
const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (req.method === "GET" && url.pathname === "/api/files") return json(res, 200, { files: listFiles() });
  if (req.method === "POST" && url.pathname === "/api/transcribe") return transcribe(req, res);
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
  console.log("\nModel: Whisper medium.en | CPU threads: " + THREADS);
  console.log("Keep Termux open while transcribing. Press Ctrl+C to stop.\n");
});
