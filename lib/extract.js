import { spawn } from 'node:child_process';
import { rmSync, renameSync } from 'node:fs';
import path from 'node:path';
import ffmpegPath from 'ffmpeg-static';
import { ensureDir, listFrames } from './util.js';

// Stage 1: video → deduplicated frames. fps samples the video, mpdecimate
// drops frames that barely differ from the previous kept one (static screen
// between scrolls), -fps_mode vfr keeps the survivors' timestamps.
//
// ffmpeg writes into frames.tmp and the directory is promoted to frames/ only
// on success, so an interrupted extraction can never masquerade as a complete
// cached one. A fresh extraction also invalidates transcripts/ and
// documents.md — they describe frames that no longer exist.
export async function extract({ video, outDir, fps, hi, lo, frac, force }) {
  const framesDir = path.join(outDir, 'frames');

  const existing = listFrames(framesDir);
  if (existing.length > 0 && !force) {
    return { framesDir, frames: existing, skipped: true };
  }

  const tmpDir = `${framesDir}.tmp`;
  rmSync(tmpDir, { recursive: true, force: true });
  ensureDir(tmpDir);

  const args = [
    '-hide_banner',
    '-y',
    '-i', video,
    '-vf', `fps=${fps},mpdecimate=hi=${hi}:lo=${lo}:frac=${frac}`,
    '-fps_mode', 'vfr',
    '-q:v', '2',
    path.join(tmpDir, '%03d.jpg'),
  ];

  await new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (d) => {
      stderr += d;
      if (stderr.length > 65536) stderr = stderr.slice(-32768);
    });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with code ${code}:\n${stderr.split('\n').slice(-15).join('\n')}`));
    });
  });

  const frames = listFrames(tmpDir);
  if (frames.length === 0) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw new Error('ffmpeg produced no frames — check the input video and --fps/--hi/--lo/--frac values');
  }

  rmSync(framesDir, { recursive: true, force: true });
  renameSync(tmpDir, framesDir);
  rmSync(path.join(outDir, 'transcripts'), { recursive: true, force: true });
  rmSync(path.join(outDir, 'documents.md'), { force: true });

  return { framesDir, frames, skipped: false };
}
