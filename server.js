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
  if (t.id !== "ytshort" && t.id !== "ytlong") return false;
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
  let stopping = false;
  let confirmTimer = null;
  let confirmLive = null;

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
        stopping = true;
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

      // Two YouTube destinations from one phone feed, each its own key:
      // ytshort = খাড়া 720x1280, ytlong = আড়াআড়ি 1280x720. Either or both.
      const join = (t) => `${t.url.trim().replace(/\/+$/, "")}/${t.key.trim()}`;
      const shortTargets = allTargets.filter((t) => t.id === "ytshort").map(join);
      const longTargets = allTargets.filter((t) => t.id === "ytlong").map(join);
      const both = shortTargets.length > 0 && longTargets.length > 0;

      const args = ["-hide_banner", "-loglevel", "warning", "-i", "pipe:0"];
      if (HAS_LOGO) args.push("-loop", "1", "-i", LOGO_PATH);

      // Long: scale to fit 1280x720 + black pad, never stretch.
      // Short: centre-crop to 9:16 from any source shape, scale 720x1280.
      const longFilter = "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1";
      const shortFilter = "crop='min(iw,ih*9/16)':'min(ih,iw*16/9)',scale=720:1280,setsar=1";
      const filters = [];
      if (both) {
        filters.push("[0:v]split=2[vl][vs]");
        if (HAS_LOGO) {
          filters.push("[1:v]split=2[lgA][lgB]", "[lgA]scale=110:-1[lg1]", "[lgB]scale=90:-1[lg2]");
          filters.push(`[vl]${longFilter}[vlong]`, "[vlong][lg1]overlay=W-w-20:20:shortest=1[outLong]");
          filters.push(`[vs]${shortFilter}[vshort]`, "[vshort][lg2]overlay=W-w-16:16:shortest=1[outShort]");
        } else {
          filters.push(`[vl]${longFilter}[outLong]`, `[vs]${shortFilter}[outShort]`);
        }
        if (hasAudio) filters.push("[0:a]asplit=2[aLong][aShort]");
      } else if (longTargets.length) {
        if (HAS_LOGO) filters.push("[1:v]scale=110:-1[lg1]", `[0:v]${longFilter}[vlong]`, "[vlong][lg1]overlay=W-w-20:20:shortest=1[outLong]");
        else filters.push(`[0:v]${longFilter}[outLong]`);
      } else {
        if (HAS_LOGO) filters.push("[1:v]scale=90:-1[lg2]", `[0:v]${shortFilter}[vshort]`, "[vshort][lg2]overlay=W-w-16:16:shortest=1[outShort]");
        else filters.push(`[0:v]${shortFilter}[outShort]`);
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

      if (longTargets.length) {
        const tee = longTargets.map((u) => `[f=flv:onfail=ignore]${u}`).join("|");
        args.push(...outArgs("[outLong]", both ? "[aLong]" : "0:a", bitrate), "-f", "tee", tee);
      }
      if (shortTargets.length) {
        const tee = shortTargets.map((u) => `[f=flv:onfail=ignore]${u}`).join("|");
        args.push(...outArgs("[outShort]", both ? "[aShort]" : "0:a", Math.min(bitrate, 2800)), "-f", "tee", tee);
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
      const proc = ffmpeg;
      stopping = false;
      let confirmed = false;
      // Confirm "live" only after real video data arrived AND ffmpeg
      // survived opening the RTMP outputs (wrong key/unreachable = it exits).
      confirmLive = () => {
        if (confirmed || confirmTimer) return;
        confirmTimer = setTimeout(() => {
          confirmTimer = null;
          if (ffmpeg === proc && !stopping) {
            confirmed = true;
            send({ type: "status", live: true });
            send({ type: "log", message: `🔴 লাইভ চলছে: ${[longTargets.length ? "🖥️ লং" : "", shortTargets.length ? "📱 শর্ট" : ""].filter(Boolean).join(" + ")} YouTube লাইভে পাঠানো হচ্ছে।` });
          }
        }, 1500);
        confirmTimer.unref();
      };
      ffmpeg.on("error", () => {
        clearTimeout(confirmTimer); confirmTimer = null; confirmLive = null;
        if (ffmpeg === proc) ffmpeg = null;
        send({ type: "error", message: "ffmpeg পাওয়া যায়নি। সার্ভারে ffmpeg ইনস্টল করুন।" });
        send({ type: "status", live: false });
      });
      ffmpeg.on("close", () => {
        clearTimeout(confirmTimer); confirmTimer = null; confirmLive = null;
        const wasStopping = stopping;
        if (ffmpeg === proc) ffmpeg = null;
        secretKeys = [];
        if (!wasStopping) {
          send({ type: "error", message: confirmed
            ? "লাইভ হঠাৎ বন্ধ হয়ে গেছে। Stream Key ঠিক আছে কিনা দেখে আবার চেষ্টা করো।"
            : "লাইভ শুরু হয়নি। Stream Key ঠিক আছে কিনা আর YouTube-এ লাইভের অনুমতি আছে কিনা দেখো।" });
        }
        send({ type: "status", live: false });
      });
      send({ type: "status", live: false, ready: true });
      send({ type: "log", message: "🟡 সার্ভার লাইভ তৈরি করছে…" });
      return;
    }

    // Binary video chunk
    if (ffmpeg && ffmpeg.stdin.writable) {
      if (confirmLive) confirmLive();
      try { ffmpeg.stdin.write(data); } catch {}
    }
  });

  ws.on("close", stopFfmpeg);
  ws.on("error", stopFfmpeg);
});

const PORT = process.env.PORT || 8080;
server.listen(PORT, () => console.log(`Multistream Studio running on http://localhost:${PORT}`));
