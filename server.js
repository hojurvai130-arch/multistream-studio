import express from "express";
import http from "http";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { WebSocketServer } from "ws";
import { spawn } from "child_process";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.static(path.join(__dirname, "public")));
app.get("/health", (_req, res) => res.json({ ok: true }));

const server = http.createServer(app);
const wss = new WebSocketServer({ server, maxPayload: 8 * 1024 * 1024 });

const LOGO_PATH = path.join(__dirname, "logo.png");
const HAS_LOGO = fs.existsSync(LOGO_PATH);

// Never log stream keys. Redact anything that looks like a key in ffmpeg output.
function redact(text, keys) {
  let out = String(text);
  for (const k of keys) {
    if (k) out = out.split(k).join("***");
  }
  // Also hide rtmp urls generally
  out = out.replace(/rtmps?:\/\/\S+/gi, "rtmp://***");
  return out;
}

function validTarget(t) {
  if (!t || !t.enabled) return false;
  if (typeof t.url !== "string" || typeof t.key !== "string") return false;
  const url = t.url.trim();
  const key = t.key.trim();
  if (!key || key.length > 512 || /\s/.test(key)) return false;
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== "rtmp:" && u.protocol !== "rtmps:") return false;
  if (!u.hostname) return false;
  return true;
}

wss.on("connection", (ws) => {
  let ffmpeg = null;
  let secretKeys = [];

  const send = (obj) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
  };

  function stopFfmpeg() {
    if (!ffmpeg) return;
    const proc = ffmpeg;
    ffmpeg = null;
    try { proc.stdin.end(); } catch {}
    try { proc.kill("SIGINT"); } catch {}
    setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} }, 4000).unref();
  }

  ws.on("message", (data, isBinary) => {
    // Binary frames are MediaRecorder chunks. Text frames are JSON control.
    if (!isBinary) {
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }

      if (msg.type === "stop") {
        stopFfmpeg();
        send({ type: "status", live: false });
        return;
      }
      if (msg.type !== "start" || ffmpeg) return;

      const allTargets = (Array.isArray(msg.targets) ? msg.targets : []).filter(validTarget);
      if (!allTargets.length) {
        send({ type: "error", message: "কমপক্ষে একটি প্ল্যাটফর্মের ঠিক RTMP URL ও Key দিন।" });
        return;
      }
      secretKeys = allTargets.map((t) => t.key.trim());
      const bitrate = Math.min(8000, Math.max(800, Number(msg.bitrateKbps || 3500) || 3500));
      const hasAudio = msg.hasAudio !== false;

      const join = (t) => `${t.url.trim().replace(/\/+$/, "")}/${t.key.trim()}`;
      const landscapeTargets = allTargets.filter((t) => t.id !== "tt").map(join);
      const tiktokTargets = allTargets.filter((t) => t.id === "tt").map(join);
      const both = landscapeTargets.length > 0 && tiktokTargets.length > 0;

      const args = ["-hide_banner", "-loglevel", "warning", "-i", "pipe:0"];
      if (HAS_LOGO) args.push("-loop", "1", "-i", LOGO_PATH);

      const filters = [];
      if (both) {
        filters.push("[0:v]split=2[v16][v9]");
        if (HAS_LOGO) {
          filters.push("[1:v]split=2[lgA][lgB]", "[lgA]scale=110:-1[lg1]", "[lgB]scale=90:-1[lg2]");
          filters.push("[v16][lg1]overlay=W-w-20:20:shortest=1[out16]");
          filters.push("[v9]crop=ih*9/16:ih,scale=720:1280[v9c]", "[v9c][lg2]overlay=W-w-16:16:shortest=1[out9]");
        } else {
          filters.push("[v16]null[out16]", "[v9]crop=ih*9/16:ih,scale=720:1280[out9]");
        }
        if (hasAudio) filters.push("[0:a]asplit=2[a16][a9]");
      } else if (landscapeTargets.length) {
        if (HAS_LOGO) filters.push("[1:v]scale=110:-1[lg1]", "[0:v][lg1]overlay=W-w-20:20:shortest=1[out16]");
        else filters.push("[0:v]null[out16]");
      } else {
        if (HAS_LOGO) filters.push("[1:v]scale=90:-1[lg2]", "[0:v]crop=ih*9/16:ih,scale=720:1280[v9c]", "[v9c][lg2]overlay=W-w-16:16:shortest=1[out9]");
        else filters.push("[0:v]crop=ih*9/16:ih,scale=720:1280[out9]");
      }
      args.push("-filter_complex", filters.join(";"));

      const outArgs = (label, audioLabel, br) => {
        const a = ["-map", label];
        if (hasAudio) a.push("-map", audioLabel);
        a.push(
          "-c:v", "libx264", "-preset", process.env.FFMPEG_PRESET || "veryfast", "-tune", "zerolatency",
          "-b:v", `${br}k`, "-maxrate", `${br}k`, "-bufsize", `${br * 2}k`,
          "-pix_fmt", "yuv420p", "-g", "60", "-r", "30"
        );
        if (hasAudio) a.push("-c:a", "aac", "-b:a", "128k", "-ar", "44100");
        return a;
      };

      if (landscapeTargets.length) {
        const tee = landscapeTargets.map((u) => `[f=flv:onfail=ignore]${u}`).join("|");
        args.push(...outArgs("[out16]", both ? "[a16]" : "0:a", bitrate), "-f", "tee", tee);
      }
      if (tiktokTargets.length) {
        const tee = tiktokTargets.map((u) => `[f=flv:onfail=ignore]${u}`).join("|");
        args.push(...outArgs("[out9]", both ? "[a9]" : "0:a", 2800), "-f", "tee", tee);
      }

      try {
        ffmpeg = spawn("ffmpeg", args, { stdio: ["pipe", "ignore", "pipe"] });
      } catch {
        send({ type: "error", message: "সার্ভারে ffmpeg চালু করা যায়নি।" });
        return;
      }
      ffmpeg.stdin.on("error", () => {}); // EPIPE when ffmpeg exits early
      ffmpeg.stderr.on("data", (d) => {
        const line = redact(d.toString(), secretKeys).trim();
        if (line) send({ type: "log", message: line.slice(-220) });
      });
      ffmpeg.on("error", () => {
        ffmpeg = null;
        send({ type: "error", message: "ffmpeg পাওয়া যায়নি। সার্ভারে ffmpeg ইনস্টল করুন।" });
        send({ type: "status", live: false });
      });
      ffmpeg.on("close", () => {
        ffmpeg = null;
        secretKeys = [];
        send({ type: "status", live: false });
      });
      send({ type: "status", live: true });
      send({ type: "log", message: `লাইভ শুরু: ${allTargets.length}টি প্ল্যাটফর্মে পাঠানো হচ্ছে।` });
      return;
    }

    // Binary video chunk
    if (ffmpeg && ffmpeg.stdin.writable) {
      try { ffmpeg.stdin.write(data); } catch {}
    }
  });

  ws.on("close", stopFfmpeg);
  ws.on("error", stopFfmpeg);
});

const PORT = process.env.PORT || 8080;
server.listen(PORT, () => console.log(`Multistream Studio running on http://localhost:${PORT}`));
