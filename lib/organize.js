import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { completion, ContextOverflowError } from '@qvac/sdk';
import { listTranscripts, stripThink, unwrapFence } from './util.js';

const ORGANIZE_PROMPT = `Below are markdown transcripts of frames captured from a screen-share video, labeled by frame number, in chronological order. Consecutive frames often show the same document while scrolling, so their content overlaps.

Your task:
1. Group the content into distinct documents (e.g. a spreadsheet, an email, a report).
2. Merge fragments of the same document captured across multiple frames into one continuous text. Content repeated across frames must appear only once.
3. Preserve tables and structure as markdown.

Format the result as one section per document: a "## " heading with a short title you choose for that document, then a line starting with "Source frames: " listing the frame numbers it came from (for example "Source frames: 003-009, 014"), then a blank line, then the document's full merged content. Output only these sections — no commentary before, between, or after them.

TRANSCRIPTS:

`;

const MERGE_PROMPT = `Below are partial results, each already organized from a different chronological segment of the same screen-share video. Documents may span segment boundaries: when two sections describe the same document, merge them into one — deduplicate overlapping content and combine their "Source frames" lists. Keep the same structure (a "## " title heading, a "Source frames: " line, a blank line, then the content) and output only the final document sections with no extra commentary.

PARTIAL RESULTS:

`;

// Rough chars-per-token estimate; the input budget leaves room in the 16k
// context for the prompt and up to `predict` output tokens.
const INPUT_BUDGET_CHARS = 36000;
const MIN_BUDGET_CHARS = 4000;

// Stage 3: transcripts → output/documents.md via text-only completion.
// If the labeled transcripts exceed the input budget they are organized in
// chronological batches, then the batch outputs are merged hierarchically.
export async function organize({ transcriptsDir, outDir, session, force }) {
  const docPath = path.join(outDir, 'documents.md');

  const files = listTranscripts(transcriptsDir);
  if (files.length === 0) {
    throw new Error(`no transcripts found in ${transcriptsDir} — run "docparse transcribe" first`);
  }

  // Skip only if documents.md is newer than every transcript — a rerun that
  // retried previously failed frames produces fresh transcripts that must
  // reach the final document.
  if (existsSync(docPath) && !force) {
    const docTime = statSync(docPath).mtimeMs;
    const newest = Math.max(...files.map((f) => statSync(path.join(transcriptsDir, f)).mtimeMs));
    if (docTime >= newest) {
      return { docPath, skipped: true };
    }
  }

  const sections = files.map((f) => {
    const num = f.replace(/\.md$/, '');
    return `### Frame ${num}\n\n${readFileSync(path.join(transcriptsDir, f), 'utf8').trim()}`;
  });

  const modelId = await session.text();

  let budget = INPUT_BUDGET_CHARS;
  for (;;) {
    try {
      const markdown = await organizeWithBudget(modelId, sections, budget);
      writeFileSync(docPath, markdown.trim() + '\n');
      return { docPath, skipped: false, transcripts: files.length };
    } catch (err) {
      if (err instanceof ContextOverflowError && budget / 2 >= MIN_BUDGET_CHARS) {
        budget = Math.floor(budget / 2);
        console.log(`  context overflow — retrying with smaller batches (${budget} chars)`);
        continue;
      }
      throw err;
    }
  }
}

async function organizeWithBudget(modelId, sections, budget) {
  const batches = chunkByChars(sections, budget);
  if (batches.length === 1) {
    return complete(modelId, ORGANIZE_PROMPT + batches[0].join('\n\n'));
  }

  console.log(`  transcripts exceed one context window — organizing in ${batches.length} batches`);
  let partials = [];
  for (const [i, batch] of batches.entries()) {
    process.stdout.write(`  batch ${i + 1}/${batches.length} ...`);
    partials.push(await complete(modelId, ORGANIZE_PROMPT + batch.join('\n\n')));
    process.stdout.write('\r\x1b[K');
  }

  // Hierarchical merge: fold batch outputs together, never exceeding the
  // input budget per merge call.
  let round = 0;
  while (partials.length > 1) {
    round++;
    const groups = chunkByChars(partials, budget);
    if (groups.length === partials.length && groups.every((g) => g.length === 1)) {
      // Nothing can be grouped without blowing the budget; merge pairwise anyway.
      groups.length = 0;
      for (let i = 0; i < partials.length; i += 2) {
        groups.push(partials.slice(i, i + 2));
      }
    }
    const next = [];
    for (const [i, group] of groups.entries()) {
      if (group.length === 1) {
        next.push(group[0]);
        continue;
      }
      process.stdout.write(`  merge round ${round}, ${i + 1}/${groups.length} ...`);
      const labeled = group.map((p, j) => `--- segment ${j + 1} ---\n\n${p}`);
      next.push(await complete(modelId, MERGE_PROMPT + labeled.join('\n\n')));
      process.stdout.write('\r\x1b[K');
    }
    partials = next;
  }
  return partials[0];
}

function chunkByChars(pieces, budget) {
  const chunks = [];
  let current = [];
  let size = 0;
  for (const piece of pieces) {
    if (current.length > 0 && size + piece.length > budget) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(piece);
    size += piece.length;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

async function complete(modelId, prompt) {
  const run = completion({
    modelId,
    history: [{ role: 'user', content: prompt }],
    stream: true,
    generationParams: { temp: 0.2, predict: 4096, reasoning_budget: 0, repeat_penalty: 1.05 },
  });
  const final = await run.final;
  const text = unwrapFence((final.contentText || stripThink(final.raw?.fullText || '')).trim()).trim();
  if (!text) throw new Error('model returned an empty organization result');
  return text;
}
