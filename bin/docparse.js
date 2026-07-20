#!/usr/bin/env node
import '../lib/qvac-config.js';
import { parseArgs } from 'node:util';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { extract } from '../lib/extract.js';
import { transcribe } from '../lib/transcribe.js';
import { organize } from '../lib/organize.js';
import { createModelSession, resolvePreset, DEFAULT_PRESET, PRESETS } from '../lib/models.js';
import { ensureDir, fmtDuration } from '../lib/util.js';

const USAGE = `docparse — extract document data from screen-share videos, 100% locally

Usage:
  docparse run <video>                all stages: extract -> transcribe -> organize
  docparse extract <video>            video -> {out}/frames/NNN.jpg
  docparse transcribe <framesDir>     frames -> {out}/transcripts/NNN.md
  docparse organize <transcriptsDir>  transcripts -> {out}/documents.md

Flags:
  --out <dir>     output directory (default ./output)
  --fps <n>       frames sampled per second before dedup (default 1)
  --hi <n>        mpdecimate hi threshold (default 768)
  --lo <n>        mpdecimate lo threshold (default 320)
  --frac <n>      mpdecimate frac (default 0.5)
  --model <name>  model preset (default ${DEFAULT_PRESET}): ${Object.keys(PRESETS).join(' | ')}
  --force         redo stages even if their output already exists
  -h, --help      show this help

Each stage caches its output under --out and is skipped on rerun; use --force
to redo. Failed frames are retried automatically on the next run.`;

function fail(msg) {
  console.error(`docparse: ${msg}`);
  process.exit(1);
}

function num(name, value, { positive = false } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || (positive && n === 0)) {
    fail(`--${name} must be a ${positive ? 'positive' : 'non-negative'} number, got "${value}"`);
  }
  return n;
}

function requireDir(p, what) {
  if (!existsSync(p) || !statSync(p).isDirectory()) fail(`${what} directory not found: ${p}`);
  return p;
}

function requireFile(p, what) {
  if (!existsSync(p) || !statSync(p).isFile()) fail(`${what} not found: ${p}`);
  return p;
}

let values, positionals;
try {
  ({ values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: 'string', default: './output' },
      fps: { type: 'string', default: '1' },
      hi: { type: 'string', default: '768' },
      lo: { type: 'string', default: '320' },
      frac: { type: 'string', default: '0.5' },
      model: { type: 'string', default: DEFAULT_PRESET },
      force: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  }));
} catch (err) {
  fail(err.message);
}

if (values.help || positionals.length === 0) {
  console.log(USAGE);
  process.exit(values.help ? 0 : 1);
}

const [command, input] = positionals;
const COMMANDS = ['run', 'extract', 'transcribe', 'organize'];
if (!COMMANDS.includes(command)) fail(`unknown command "${command}"\n\n${USAGE}`);
if (!input) fail(`command "${command}" requires an input argument\n\n${USAGE}`);

const opts = {
  outDir: path.resolve(values.out),
  fps: num('fps', values.fps, { positive: true }),
  hi: num('hi', values.hi),
  lo: num('lo', values.lo),
  frac: num('frac', values.frac),
  force: values.force,
};
try {
  resolvePreset(values.model);
} catch (err) {
  fail(err.message);
}

const started = Date.now();
const summary = { frames: null, ok: 0, cached: 0, failed: [], docPath: null };
const session = createModelSession(values.model);

function tally(results) {
  for (const r of results) {
    if (r.status === 'ok') summary.ok++;
    else if (r.status === 'cached') summary.cached++;
    else summary.failed.push(r.frame);
  }
}

async function stageExtract(video) {
  const res = await extract({ video: requireFile(video, 'video'), ...opts });
  summary.frames = res.frames.length;
  console.log(
    res.skipped
      ? `* extract: ${res.frames.length} frames already in ${res.framesDir} (use --force to redo)`
      : `* extract: kept ${res.frames.length} unique frames -> ${res.framesDir}`
  );
  return res.framesDir;
}

async function stageTranscribe(framesDir) {
  const res = await transcribe({ framesDir: requireDir(framesDir, 'frames'), session, ...opts });
  tally(res.results);
  if (res.skipped) {
    console.log(`* transcribe: all ${summary.cached} transcripts already in ${res.transcriptsDir} (use --force to redo)`);
  }
  return res.transcriptsDir;
}

async function stageOrganize(transcriptsDir) {
  const res = await organize({ transcriptsDir: requireDir(transcriptsDir, 'transcripts'), session, ...opts });
  summary.docPath = res.docPath;
  console.log(
    res.skipped
      ? `* organize: ${res.docPath} already exists (use --force to redo)`
      : `* organize: wrote ${res.docPath}`
  );
}

try {
  ensureDir(opts.outDir);
  if (command === 'run') {
    const framesDir = await stageExtract(input);
    const transcriptsDir = await stageTranscribe(framesDir);
    await stageOrganize(transcriptsDir);
  } else if (command === 'extract') {
    await stageExtract(input);
  } else if (command === 'transcribe') {
    await stageTranscribe(input);
  } else if (command === 'organize') {
    await stageOrganize(input);
  }
} catch (err) {
  await session.release().catch(() => {});
  console.error(`\ndocparse: ${err.message}`);
  process.exit(1);
}

await session.release().catch(() => {});

console.log('\n── summary ──────────────────────────');
if (summary.frames !== null) console.log(`frames kept:  ${summary.frames}`);
if (summary.ok || summary.cached || summary.failed.length) {
  const cached = summary.cached ? ` (${summary.cached} cached)` : '';
  console.log(`transcribed:  ${summary.ok + summary.cached}${cached}`);
}
if (summary.failed.length) {
  console.log(`failed:       ${summary.failed.length} (${summary.failed.join(', ')}) — rerun to retry`);
}
if (summary.docPath) {
  const rel = path.relative(process.cwd(), summary.docPath);
  console.log(`documents:    ${rel.startsWith('..') ? summary.docPath : rel}`);
}
console.log(`total time:   ${fmtDuration(Date.now() - started)}`);

// Exit code 2: pipeline completed but some frames failed (scripts must not
// treat the incomplete documents.md as a full success). Explicit exit also
// guarantees no hang on a lingering worker handle.
process.exit(summary.failed.length > 0 ? 2 : 0);
