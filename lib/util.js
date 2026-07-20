import { mkdirSync, readdirSync, existsSync } from 'node:fs';

export function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
  return dir;
}

// Numeric sort: ffmpeg's %03d pattern widens past 999 (1000.jpg), which a
// lexicographic sort would order before 999.jpg and scramble chronology.
const byFrameNumber = (a, b) => parseInt(a, 10) - parseInt(b, 10);

export function listFrames(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^\d+\.jpg$/.test(f))
    .sort(byFrameNumber);
}

export function listTranscripts(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^\d+\.md$/.test(f))
    .sort(byFrameNumber);
}

export function fmtBytes(n) {
  if (!Number.isFinite(n)) return '?';
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(0)} MB`;
  return `${(n / 1e3).toFixed(0)} kB`;
}

export function fmtDuration(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

// Single-line \r progress for model downloads. The SDK downloads the main
// model and mmproj concurrently with independent progress callbacks, so
// updates are aggregated per downloadKey into one combined line. On a TTY the
// line redraws in place (throttled); piped output gets one line per 10%.
export function makeDownloadRenderer(label) {
  const files = new Map();
  let printedAny = false;
  let lastDraw = 0;
  let lastPct = -10;
  const isTTY = Boolean(process.stderr.isTTY);
  const onProgress = (p) => {
    const set = p.fileSetInfo;
    if (set) files.set('set', { downloaded: set.overallDownloaded, total: set.overallTotal });
    else files.set(p.downloadKey ?? 'file', { downloaded: p.downloaded, total: p.total });
    let done = 0;
    let total = 0;
    for (const f of files.values()) {
      done += f.downloaded;
      total += f.total;
    }
    if (total <= 0) return;
    const pct = Math.min(100, Math.floor((done / total) * 100));
    const line = `  downloading ${label}: ${pct}% (${fmtBytes(done)} / ${fmtBytes(total)})`;
    if (isTTY) {
      const now = Date.now();
      if (now - lastDraw < 100 && pct < 100) return;
      lastDraw = now;
      process.stderr.write(`\r${line.padEnd(80).slice(0, 80)}`);
      printedAny = true;
    } else if (pct >= lastPct + 10) {
      lastPct = pct - (pct % 10);
      process.stderr.write(`${line}\n`);
    }
  };
  const finish = () => {
    if (printedAny) process.stderr.write(`\r${' '.repeat(80)}\r`);
  };
  return { onProgress, finish };
}

// Fallback hygiene: when contentText is empty and we fall back to the raw
// model output, reasoning spans (possibly unterminated) must not leak into
// transcripts or documents.
export function stripThink(text) {
  return text.replace(/<think>[\s\S]*?(<\/think>|$)/g, '');
}

// Models often wrap their whole answer in a ```markdown fence; unwrap a
// single outer fence so downstream stages see clean markdown.
export function unwrapFence(text) {
  const m = text.trim().match(/^```[a-z]*\n([\s\S]*?)\n?```$/);
  return m ? m[1] : text;
}

const OOM_RE = /out of memory|failed to allocate|cannot allocate|allocat\w* fail|insufficient memory|not enough (memory|space)|\boom\b|memory limit/i;

export function isOomError(err) {
  return OOM_RE.test(String(err?.message ?? err));
}
