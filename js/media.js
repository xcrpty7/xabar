// Голосовые сообщения (MediaRecorder + живая волна) и звуки звонка (WebAudio, без файлов).
let rec = null;

const pickMime = () =>
  ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/webm'].find(
    (m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m)
  ) || '';

const stopStream = (stream) => stream.getTracks().forEach((t) => t.stop());

// true — запись пошла; false — уже идёт другая (новый поток закрыт, микрофон не залипает).
export async function startRec(onLevel) {
  if (rec) return false;
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true },
  });
  if (rec) {
    stopStream(stream);
    return false;
  }
  let ac = null;
  try {
    const mime = pickMime();
    const mr = new MediaRecorder(stream, mime ? { mimeType: mime, audioBitsPerSecond: 32000 } : {});
    const chunks = [];
    mr.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    ac = new (window.AudioContext || window.webkitAudioContext)();
    const an = ac.createAnalyser();
    an.fftSize = 512;
    ac.createMediaStreamSource(stream).connect(an);
    const buf = new Uint8Array(an.fftSize);
    const levels = [];
    const t0 = performance.now();
    const timer = setInterval(() => {
      an.getByteTimeDomainData(buf);
      let sum = 0;
      for (const v of buf) sum += ((v - 128) / 128) ** 2;
      const lvl = Math.min(1, Math.sqrt(sum / buf.length) * 3.2);
      levels.push(lvl);
      onLevel && onLevel(lvl, (performance.now() - t0) / 1000);
    }, 70);
    mr.start(250);
    rec = { mr, stream, ac, chunks, levels, t0, timer, mime: mr.mimeType || mime || 'audio/webm' };
    return true;
  } catch (e) {
    stopStream(stream);
    ac?.close().catch(() => {});
    throw e;
  }
}

export function isRecording() {
  return !!rec;
}

export function stopRec(keep) {
  const r = rec;
  rec = null;
  if (!r) return Promise.resolve(null);
  clearInterval(r.timer);
  return new Promise((resolve) => {
    r.mr.onstop = () => {
      stopStream(r.stream);
      r.ac.close();
      const duration = (performance.now() - r.t0) / 1000;
      if (!keep || duration < 0.6) return resolve(null);
      const blob = new Blob(r.chunks, { type: r.mime });
      resolve({ blob, mime: r.mime, duration, wave: JSON.stringify(waveform(r.levels, 40)) });
    };
    r.mr.stop();
  });
}

function waveform(levels, n) {
  if (!levels.length) return Array(n).fill(2);
  const out = [];
  for (let i = 0; i < n; i++) {
    const a = Math.floor((i * levels.length) / n);
    const b = Math.max(a + 1, Math.floor(((i + 1) * levels.length) / n));
    out.push(Math.max(...levels.slice(a, b)));
  }
  const max = Math.max(...out, 0.05);
  return out.map((v) => Math.max(2, Math.round((v / max) * 24)));
}

// ---- звуки ----
let actx = null;
let ringTimer = null;

export function tone(freqs, len, vol = 0.07) {
  try {
    actx = actx || new (window.AudioContext || window.webkitAudioContext)();
    if (actx.state === 'suspended') actx.resume();
    const g = actx.createGain();
    const t = actx.currentTime;
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(vol, t + 0.02);
    g.gain.setValueAtTime(vol, t + len - 0.05);
    g.gain.linearRampToValueAtTime(0, t + len);
    g.connect(actx.destination);
    for (const f of freqs) {
      const o = actx.createOscillator();
      o.type = 'sine';
      o.frequency.value = f;
      o.connect(g);
      o.start(t);
      o.stop(t + len);
    }
  } catch (e) {
    console.warn('audio', e);
  }
}

export function ring(kind) {
  stopRing();
  const play =
    kind === 'in'
      ? () => {
          tone([659], 0.16);
          setTimeout(() => tone([880], 0.16), 190);
          setTimeout(() => tone([988], 0.3), 380);
          navigator.vibrate && navigator.vibrate([300, 200, 300]);
        }
      : () => tone([440, 480], 1.4, 0.05);
  play();
  ringTimer = setInterval(play, kind === 'in' ? 1800 : 3500);
}

export function stopRing() {
  clearInterval(ringTimer);
  ringTimer = null;
}

export const blip = () => tone([880, 1320], 0.09, 0.04);
