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

const STITCH_PROMPT = `Below are two document sections, organized from adjacent chronological segments of the same screen-share video. Decide whether they are fragments of the SAME document (e.g. one page captured across a batch boundary while scrolling).

If they are the same document: output ONE merged section — a "## " title heading, a "Source frames: " line combining both frame lists, a blank line, then the deduplicated merged content.
If they are different documents: output BOTH sections again, completely unchanged.
Output only the section(s), no commentary.

SECTION A (end of earlier segment):

`;

// Rough chars-per-token estimate; the input budget leaves room in the 16k
// context for the prompt and a proportionally sized output (organizing can
// legitimately need almost as many tokens out as in).
const INPUT_BUDGET_CHARS = 24000;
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

// Map-reduce that can only stitch, never drop: each batch is organized into
// document sections independently, sections are carried forward verbatim, and
// the model is consulted ONLY about each batch boundary (whether the last
// document of batch N continues as the first document of batch N+1). Total
// output volume therefore scales with the input instead of being squeezed
// through one predict-capped completion.
async function organizeWithBudget(modelId, sections, budget) {
  const batches = chunkByChars(sections, budget);
  if (batches.length === 1) {
    return complete(modelId, ORGANIZE_PROMPT + batches[0].join('\n\n'));
  }

  console.log(`  transcripts exceed one context window — organizing in ${batches.length} batches`);
  const debugDir = process.env.DOCPARSE_DEBUG_DIR;
  const partials = [];
  for (const [i, batch] of batches.entries()) {
    process.stdout.write(`  batch ${i + 1}/${batches.length} ...`);
    partials.push(await complete(modelId, ORGANIZE_PROMPT + batch.join('\n\n')));
    if (debugDir) writeFileSync(path.join(debugDir, `batch-${i + 1}.md`), partials[i]);
    process.stdout.write('\r\x1b[K');
  }

  // Split each batch output into "## " sections, then stitch boundaries.
  const docs = splitSections(partials[0]);
  for (let i = 1; i < partials.length; i++) {
    process.stdout.write(`  stitching boundary ${i}/${partials.length - 1} ...`);
    const next = splitSections(partials[i]);
    const a = docs[docs.length - 1];
    const b = next[0];
    if (a && b) {
      const stitched = await complete(
        modelId,
        `${STITCH_PROMPT}${a}\n\nSECTION B (start of later segment):\n\n${b}`
      );
      if (debugDir) writeFileSync(path.join(debugDir, `stitch-${i}.md`), stitched);
      docs.splice(docs.length - 1, 1, ...splitSections(stitched));
      docs.push(...next.slice(1));
    } else {
      docs.push(...next);
    }
    process.stdout.write('\r\x1b[K');
  }
  return docs.join('\n\n---\n\n');
}

// Split organized markdown into document sections. A "## " line only starts
// a new document when the next non-empty line is its "Source frames:" line —
// document content routinely contains its own "## " subheadings, which must
// not be treated as boundaries.
function splitSections(markdown) {
  const lines = markdown.split('\n');
  const sections = [];
  let current = [];
  for (let i = 0; i < lines.length; i++) {
    const nextNonEmpty = lines.slice(i + 1, i + 3).find((l) => l.trim() !== '') ?? '';
    const isDocStart = /^## /.test(lines[i]) && nextNonEmpty.startsWith('Source frames:');
    if (isDocStart && current.join('').trim() !== '') {
      sections.push(current.join('\n').trim());
      current = [];
    }
    current.push(lines[i]);
  }
  const last = current.join('\n').trim();
  if (last) sections.push(last);
  return sections;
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
    generationParams: { temp: 0.2, predict: 8192, reasoning_budget: 0, repeat_penalty: 1.05 },
  });
  const final = await run.final;
  if (final.stopReason === 'length') {
    console.warn('\n  warning: organize output hit the token limit — content may be truncated');
  }
  const text = unwrapFence((final.contentText || stripThink(final.raw?.fullText || '')).trim()).trim();
  if (!text) throw new Error('model returned an empty organization result');
  return text;
}
