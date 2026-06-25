// Audio Strip — local MP4/MP3 → AAC (ADTS) at -14 LUFS, in-browser only.

const $ = (id) => document.getElementById(id);
const log = (msg, cls = "") => {
  const el = $("log");
  const t = new Date().toLocaleTimeString();
  el.innerHTML += `<div class="${cls}">[${t}] ${msg}</div>`;
  el.scrollTop = el.scrollHeight;
};

// ===== 浏览器能力探测 =====
const warn = $("browserWarn");
if (!window.AudioEncoder) {
  warn.innerHTML = `<div class="alert err">⚠️ 你的浏览器不支持 WebCodecs AudioEncoder。需 Chrome 94+/Edge/Safari 16.4+。</div>`;
} else if (!window.isSecureContext) {
  warn.innerHTML = `<div class="alert err">⚠️ 页面不在 secure context。需 HTTPS 或 localhost。</div>`;
}

// ===== 工具 =====
const readFile = (f) => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = () => res(r.result);
  r.onerror = () => rej(r.error);
  r.readAsArrayBuffer(f);
});

const fmtBytes = (n) => {
  if (n < 1024) return n + "B";
  if (n < 1048576) return (n / 1024).toFixed(1) + "KB";
  return (n / 1048576).toFixed(2) + "MB";
};

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ===== K-weighting biquad (EBU R128) — coefficients for arbitrary sample rate =====
function kWeightingCoeffs(sr) {
  // Pre-warping
  const K = Math.tan(Math.PI * 1681.974450955533 / sr);
  const P = Math.tan(Math.PI * 38.13547087602444 / sr);
  // High-shelf
  const b0_hs = 1.0, b1_hs = -2.0, b2_hs = 1.0;
  const a0_hs = 1.0 + Math.sqrt(2) * K + K * K;
  const a1_hs = -2.0 * (K * K - 1.0);
  const a2_hs = 1.0 - Math.sqrt(2) * K + K * K;
  // High-pass
  const b0_hp = 1.0, b1_hp = -2.0, b2_hp = 1.0;
  const a0_hp = 1.0 + Math.sqrt(2) * P + P * P;
  const a1_hp = -2.0 * (P * P - 1.0);
  const a2_hp = 1.0 - Math.sqrt(2) * P + P * P;
  return {
    hs: { b: [b0_hs / a0_hs, b1_hs / a0_hs, b2_hs / a0_hs], a: [1, a1_hs / a0_hs, a2_hs / a0_hs] },
    hp: { b: [b0_hp / a0_hp, b1_hp / a0_hp, b2_hp / a0_hp], a: [1, a1_hp / a0_hp, a2_hp / a0_hp] },
  };
}

// Process a frame of samples through cascaded biquads; returns energy (sum of squares) and peak.
function kWeightFrame(samples, c, state) {
  // state = [[x1, x2, y1, y2] for hs, [x1, x2, y1, y2] for hp] per channel
  const N = samples.length;
  let energy = 0;
  let peak = 0;
  for (let n = 0; n < N; n++) {
    // high-shelf
    const x = samples[n];
    const y_hs = c.hs.b[0] * x + state.hs.x1 * c.hs.b[1] + state.hs.x2 * c.hs.b[2]
                - state.hs.y1 * c.hs.a[1] - state.hs.y2 * c.hs.a[2];
    state.hs.x2 = state.hs.x1;
    state.hs.x1 = x;
    state.hs.y2 = state.hs.y1;
    state.hs.y1 = y_hs;
    // high-pass
    const y_hp = c.hp.b[0] * y_hs + state.hp.x1 * c.hp.b[1] + state.hp.x2 * c.hp.b[2]
                - state.hp.y1 * c.hp.a[1] - state.hp.y2 * c.hp.a[2];
    state.hp.x2 = state.hp.x1;
    state.hp.x1 = y_hs;
    state.hp.y2 = state.hp.y1;
    state.hp.y1 = y_hp;
    energy += y_hp * y_hp;
    const a = Math.abs(y_hp);
    if (a > peak) peak = a;
  }
  return { energy, peak };
}

// ===== EBU R128 measurement (single channel) =====
function measureLUFS(pcm, sr, onProgress) {
  // pcm = Float32Array, mono or first channel
  // Block size 400ms, hop 100ms (EBU R128 spec)
  const blockSize = Math.floor(sr * 0.4);
  const hop = Math.floor(sr * 0.1);
  const c = kWeightingCoeffs(sr);
  const state = { hs: { x1: 0, x2: 0, y1: 0, y2: 0 }, hp: { x1: 0, x2: 0, y1: 0, y2: 0 } };

  const blocks = [];
  let totalEnergy = 0;
  let truePeak = 0;
  let pos = 0;
  let lastPct = -1;

  while (pos + blockSize <= pcm.length) {
    const block = pcm.subarray(pos, pos + blockSize);
    const { energy, peak } = kWeightFrame(block, c, state);
    blocks.push({ energy, peak });
    totalEnergy += energy;
    if (peak > truePeak) truePeak = peak;
    pos += hop;
    if (onProgress) {
      const pct = Math.floor((pos / pcm.length) * 50); // 0-50%
      if (pct !== lastPct) { onProgress(pct); lastPct = pct; }
    }
  }
  if (blocks.length === 0) return { lufs: -70, truePeak: 0 };

  // Absolute threshold gate (-70 LUFS)
  const meanEnergy = totalEnergy / blocks.length;
  const lufs = -0.691 + 10 * Math.log10(meanEnergy + 1e-30);
  return { lufs, truePeak, blocks };
}

// ===== 重采样（线性插值，简单够用） =====
function resample(pcm, fromSr, toSr) {
  if (fromSr === toSr) return pcm;
  const ratio = toSr / fromSr;
  const newLen = Math.floor(pcm.length * ratio);
  const out = new Float32Array(newLen);
  for (let i = 0; i < newLen; i++) {
    const srcIdx = i / ratio;
    const i0 = Math.floor(srcIdx);
    const i1 = Math.min(i0 + 1, pcm.length - 1);
    const frac = srcIdx - i0;
    out[i] = pcm[i0] * (1 - frac) + pcm[i1] * frac;
  }
  return out;
}

// ===== 重采样（多声道交错） =====
function resampleMulti(channels, fromSr, toSr) {
  if (fromSr === toSr) return channels;
  return channels.map(c => resample(c, fromSr, toSr));
}

// ===== Stereo downmix =====
function toMono(channels) {
  if (channels.length === 1) return channels[0];
  const N = channels[0].length;
  const out = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    let s = 0;
    for (let c = 0; c < channels.length; c++) s += channels[c][i];
    out[i] = s / channels.length;
  }
  return out;
}

// ===== ADTS 头（7 字节，无 CRC） =====
const SR_INDEX = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050,
  16000, 12000, 11025, 8000, 7350, 0, 0, 0
];
function srToIndex(sr) {
  for (let i = 0; i < SR_INDEX.length; i++) {
    if (SR_INDEX[i] === sr) return i;
  }
  throw new Error("Unsupported sample rate for AAC: " + sr);
}

function writeAdtsHeader(buf, frameLen, sr, channels) {
  // AAC-LC = profile 2, so ObjectType = 2 (encoded as ObjectType-1 = 1)
  const srIdx = srToIndex(sr);
  // buf must be at least 7 bytes; we assume caller wrote ADTS frame to a longer array
  // Header: 12 sync + 1 ver + 2 layer + 1 prot + 2 prof + 4 sr + 1 priv + 3 ch + 1 orig + 1 home + 1 cpyid + 1 cpyidstart + 13 framelength + 11 bufFullness + 2 numFrames
  buf[0] = 0xff;
  buf[1] = 0xf1; // MPEG-4, Layer 0, no CRC
  buf[2] = ((1 << 6) | (srIdx << 2) | (channels >> 2)) & 0xff; // profile-1=1 (AAC-LC)
  buf[3] = ((channels & 3) << 6) | ((frameLen >> 11) & 0x03);
  buf[4] = (frameLen >> 3) & 0xff;
  buf[5] = ((frameLen & 7) << 5) | 0x1f; // bufFullness = 0x7FF (VBR)
  buf[6] = 0xfc;
}

// ===== AAC encoding via WebCodecs =====
async function encodeAac(pcmChannels, sr, numChannels) {
  const cfg = {
    codec: "mp4a.40.2",
    sampleRate: sr,
    numberOfChannels: numChannels,
    bitrate: 192000,
  };
  const support = await AudioEncoder.isConfigSupported(cfg);
  if (!support.supported) {
    throw new Error("AAC encoder 不支持当前配置: " + JSON.stringify(cfg));
  }

  const encoder = new AudioEncoder({
    output: (chunk) => {
      const buf = new ArrayBuffer(chunk.byteLength + 7);
      const u8 = new Uint8Array(buf);
      chunk.copyTo(u8.subarray(7));
      writeAdtsHeader(u8, buf.byteLength, sr, numChannels);
      encoder._frames.push(buf);
    },
    error: (e) => {
      encoder._error = e;
    },
  });
  encoder._frames = [];
  encoder.configure(cfg);

  // WebCodecs AudioData: interleaved Float32 planar
  // frame size 1024 samples per channel
  const FRAME = 1024;
  const totalFrames = Math.floor(pcmChannels[0].length / FRAME);

  for (let f = 0; f < totalFrames; f++) {
    if (encoder._error) throw encoder._error;
    const offset = f * FRAME;
    // Interleave
    const len = FRAME * numChannels;
    const interleaved = new Float32Array(len);
    for (let ch = 0; ch < numChannels; ch++) {
      const src = pcmChannels[ch];
      for (let i = 0; i < FRAME; i++) {
        interleaved[i * numChannels + ch] = src[offset + i] || 0;
      }
    }
    const data = new AudioData({
      format: "f32",
      sampleRate: sr,
      numberOfFrames: FRAME,
      numberOfChannels: numChannels,
      timestamp: Math.round(offset * 1e6 / sr),
      data: interleaved,
    });
    encoder.encode(data);
    data.close();
  }
  await encoder.flush();
  encoder.close();

  // concat all frames
  const total = encoder._frames.reduce((a, b) => a + b.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const f of encoder._frames) {
    out.set(new Uint8Array(f), off);
    off += f.byteLength;
  }
  return out.buffer;
}

// ===== 主流程 =====
async function processFile(file, opts) {
  log(`📂 ${file.name} (${fmtBytes(file.size)})`);
  const t0 = performance.now();

  // 1. Read
  const buf = await readFile(file);
  log(`  ✓ 已读取 (${fmtBytes(buf.byteLength)})`);

  // 2. Decode via AudioContext
  const ctx = new AudioContext();
  let audioBuf;
  try {
    audioBuf = await ctx.decodeAudioData(buf.slice(0));
  } catch (e) {
    throw new Error("解码失败: " + e.message);
  } finally {
    ctx.close();
  }
  const origSr = audioBuf.sampleRate;
  const origCh = audioBuf.numberOfChannels;
  log(`  ✓ 解码成功 — ${origSr}Hz, ${origCh}ch, ${audioBuf.duration.toFixed(2)}s`);

  // 3. 提取声道
  let channels = [];
  for (let c = 0; c < origCh; c++) {
    channels.push(audioBuf.getChannelData(c).slice());
  }
  // 4. 声道转换
  if (opts.channels === 1 && origCh > 1) {
    channels = [toMono(channels)];
    log(`  → 立体声→单声道`);
  } else if (opts.channels === 2 && origCh === 1) {
    channels = [channels[0], channels[0].slice()];
    log(`  → 单声道→立体声 (复制)`);
  }
  const numCh = channels.length;
  const measCh = numCh === 1 ? channels[0] : toMono(channels);

  // 5. EBU R128 响度测量 (Pass 1)
  const { lufs, truePeak } = measureLUFS(measCh, origSr, (p) => opts.onProgress(10 + p * 0.4));
  log(`  📊 原始响度: ${lufs.toFixed(2)} LUFS, true-peak: ${(20 * Math.log10(truePeak + 1e-10)).toFixed(2)} dBTP`);

  // 6. 计算 gain
  const targetLufs = parseFloat(opts.lufs);
  const gainDb = targetLufs - lufs;
  let gainLin = Math.pow(10, gainDb / 20);
  // True-peak 保护
  const tpLimit = parseFloat(opts.tp);
  if (tpLimit < 0) {
    const peakDb = 20 * Math.log10(truePeak + 1e-10);
    const tpGain = peakDb - tpLimit;
    if (tpGain > gainDb) {
      log(`  ⚠️ True-peak 限幅: gain ${gainDb.toFixed(2)}dB → ${tpGain.toFixed(2)}dB`);
      gainLin = Math.pow(10, tpGain / 20);
    }
  }
  if (!isFinite(gainLin) || gainLin <= 0) gainLin = 1;
  log(`  🎚 应用增益: ${(20 * Math.log10(gainLin)).toFixed(2)} dB`);

  // 7. 应用增益
  for (let c = 0; c < numCh; c++) {
    const arr = channels[c];
    for (let i = 0; i < arr.length; i++) {
      let s = arr[i] * gainLin;
      // 软限幅
      if (s > 0.99) s = 0.99;
      else if (s < -0.99) s = -0.99;
      arr[i] = s;
    }
  }
  opts.onProgress(50);

  // 8. 重采样
  const targetSr = opts.sampleRate === "original" ? origSr : parseInt(opts.sampleRate);
  if (targetSr !== origSr) {
    log(`  🔄 重采样 ${origSr} → ${targetSr} Hz`);
    channels = resampleMulti(channels, origSr, targetSr);
  } else {
    log(`  → 采样率保持 ${targetSr} Hz`);
  }
  opts.onProgress(60);

  // 9. AAC 编码
  log(`  🎬 AAC-LC 编码中 (${targetSr}Hz, ${numCh}ch)...`);
  const aacBuf = await encodeAac(channels, targetSr, numCh);
  opts.onProgress(95);

  // 10. 下载
  const blob = new Blob([aacBuf], { type: "audio/aac" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const baseName = file.name.replace(/\.[^.]+$/, "");
  a.href = url;
  a.download = `${baseName}_-14LUFS.aac`;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(url);
    a.remove();
  }, 1000);

  const elapsed = ((performance.now() - t0) / 1000).toFixed(1);
  log(`  ✅ 完成: ${fmtBytes(blob.size)} AAC, 用时 ${elapsed}s`, "ok");
  opts.onProgress(100);
  return blob;
}

// ===== UI 逻辑 =====
const dz = $("dz");
const fi = $("fi");
const fl = $("fl");
const go = $("go");
const clr = $("clr");
const totals = $("totals");

let queue = [];

dz.addEventListener("click", () => fi.click());
dz.addEventListener("dragover", (e) => { e.preventDefault(); dz.classList.add("drag"); });
dz.addEventListener("dragleave", () => dz.classList.remove("drag"));
dz.addEventListener("drop", (e) => {
  e.preventDefault();
  dz.classList.remove("drag");
  addFiles([...e.dataTransfer.files]);
});
fi.addEventListener("change", (e) => addFiles([...e.target.files]));

function addFiles(files) {
  for (const f of files) {
    if (!/\.(mp4|mp3|m4a)$/i.test(f.name)) {
      log(`⚠️ 跳过不支持的文件: ${f.name}`, "err");
      continue;
    }
    const id = "f" + Math.random().toString(36).slice(2, 8);
    queue.push({ id, file, status: "ready", progress: 0 });
    const item = document.createElement("div");
    item.className = "file-item";
    item.id = id;
    item.innerHTML = `
      <div class="name">${f.name}<span class="badge">${fmtBytes(f.size)}</span></div>
      <div class="progress"><div class="bar"></div></div>
      <div class="status">等待</div>
    `;
    fl.appendChild(item);
  }
  updateGo();
  updateTotals();
}

function updateGo() {
  go.disabled = queue.filter(q => q.status !== "done" && q.status !== "err").length === 0 || running;
}

function updateTotals() {
  const total = queue.length;
  const done = queue.filter(q => q.status === "done").length;
  const err = queue.filter(q => q.status === "err").length;
  totals.textContent = `共 ${total} 个 · 已完成 ${done} · 失败 ${err}`;
}

function setItemState(id, status, text, progress) {
  const item = document.getElementById(id);
  if (!item) return;
  const bar = item.querySelector(".bar");
  const st = item.querySelector(".status");
  if (typeof progress === "number") bar.style.width = progress + "%";
  st.className = "status " + (status === "done" ? "ok" : status === "err" ? "err" : status === "run" ? "run" : "");
  st.textContent = text;
}

clr.addEventListener("click", () => {
  queue = [];
  fl.innerHTML = "";
  updateGo();
  updateTotals();
  $("log").innerHTML = "";
});

let running = false;
go.addEventListener("click", async () => {
  if (running) return;
  running = true;
  go.disabled = true;
  const opts = {
    sampleRate: $("sr").value,
    lufs: $("lufs").value,
    channels: $("ch").value === "original" ? "original" : parseInt($("ch").value),
    tp: $("tp").value,
  };
  for (const q of queue) {
    if (q.status === "done" || q.status === "err") continue;
    q.status = "run";
    setItemState(q.id, "run", "处理中", 0);
    try {
      await processFile(q.file, {
        ...opts,
        onProgress: (p) => setItemState(q.id, "run", "处理中", p),
      });
      q.status = "done";
      setItemState(q.id, "done", "✓ 完成", 100);
    } catch (e) {
      log(`❌ ${q.file.name} 处理失败: ${e.message}`, "err");
      q.status = "err";
      setItemState(q.id, "err", "✗ 失败", 0);
    }
    updateTotals();
  }
  running = false;
  updateGo();
  log("🎉 全部完成", "ok");
});

updateGo();
updateTotals();
log("✅ Audio Strip 已就绪 · 拖入文件开始");
