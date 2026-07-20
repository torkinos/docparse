import { writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { completion, WorkerCrashedError, WorkerShutdownError } from '@qvac/sdk';
import { ensureDir, listFrames, fmtDuration, stripThink, unwrapFence } from './util.js';

const TRANSCRIBE_PROMPT =
  'Transcribe ALL visible text and tables from this screenshot as markdown. ' +
  'Preserve table structure. Describe charts/diagrams briefly.';

// Stage 2: frames → transcripts/NNN.md, one frame at a time on the vision
// model. Each transcript is written as soon as it exists, and one bad frame
// never kills the run — it's logged, counted, and retried on the next
// invocation (a failed frame leaves no transcript file, so it isn't skipped).
export async function transcribe({ framesDir, outDir, session, force }) {
  const transcriptsDir = ensureDir(path.join(outDir, 'transcripts'));
  const frames = listFrames(framesDir);
  if (frames.length === 0) {
    throw new Error(`no frames found in ${framesDir} — run "docparse extract" first`);
  }

  const results = [];
  const pending = frames.filter((frame) => {
    const done = existsSync(path.join(transcriptsDir, frame.replace(/\.jpg$/, '.md')));
    if (done && !force) {
      results.push({ frame, status: 'cached' });
      return false;
    }
    return true;
  });

  if (pending.length === 0) {
    return { transcriptsDir, results, skipped: true };
  }

  const modelId = await session.vision();

  let i = 0;
  for (const frame of frames) {
    i++;
    if (results.some((r) => r.frame === frame)) continue; // cached above
    const prefix = `[${i}/${frames.length}] ${frame}`;
    process.stdout.write(`${prefix} ...`);
    const started = Date.now();
    try {
      const run = completion({
        modelId,
        history: [
          {
            role: 'user',
            content: TRANSCRIBE_PROMPT,
            attachments: [{ path: path.resolve(framesDir, frame) }],
          },
        ],
        stream: true,
        // reasoning_budget 0: hybrid-thinking models (Qwen3.5) otherwise burn
        // the whole predict budget on an unclosed <think> span, which the SDK
        // rejects. repeat_penalty guards against table-row repetition spirals.
        generationParams: { temp: 0.1, predict: 2048, reasoning_budget: 0, repeat_penalty: 1.1 },
      });
      const final = await run.final;
      const text = unwrapFence((final.contentText || stripThink(final.raw?.fullText || '')).trim()).trim();
      if (!text) throw new Error('model returned empty transcription');
      writeFileSync(path.join(transcriptsDir, frame.replace(/\.jpg$/, '.md')), text + '\n');
      process.stdout.write(`\r${prefix} (${fmtDuration(Date.now() - started)})\n`);
      results.push({ frame, status: 'ok' });
    } catch (err) {
      process.stdout.write(`\r${prefix} FAILED: ${err.message}\n`);
      // A dead worker fails every remaining frame instantly — abort the stage
      // instead of burning through the queue recording bogus failures.
      if (err instanceof WorkerCrashedError || err instanceof WorkerShutdownError) throw err;
      results.push({ frame, status: 'failed', error: err.message });
    }
  }

  return { transcriptsDir, results, skipped: false };
}
