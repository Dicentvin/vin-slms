/**
 * questionBank.js — a large pool of random multiple-choice questions per chapter.
 *
 *   BUILD  An admin starts a job. A background worker asks the AI for small batches of
 *          questions, each about a different part of the chapter and in a different style,
 *          rejects duplicates, and saves the rest. It paces itself under the AI provider's
 *          per-minute limit and stops when the daily limit is hit.
 *
 *   USE    A quiz is just a random draw from the bank: instant, free, and no repeats for a
 *          student until they have seen every question. Answer order is shuffled each time.
 */

import crypto from "crypto";
import BankQuestion from "../models/BankQuestion.js";
import BankJob from "../models/BankJob.js";
import DocumentChapter from "../models/DocumentChapter.js";
import Quiz from "../models/Quiz.js";
import { generateQuestionBatch, estimateBatchTokens } from "./gemini.js";

// ── Settings (all can be changed on Render without touching the code) ─────────
export const BANK_MAX = Math.min(5000, Number(process.env.BANK_MAX_PER_CHAPTER) || 2000);
const BATCH_SIZE  = Math.max(3, Math.min(15, Number(process.env.BANK_BATCH_SIZE) || 8));
// Tokens per minute this worker may use. Free Groq allows 8,000 in total, so we leave room for chat.
// After upgrading Groq, raise it (e.g. 20000) to build the bank faster.
const TPM_BUDGET  = Number(process.env.BANK_TPM_BUDGET) || 4500;

const WINDOW_CHARS = 3000;   // size of the passage the AI sees for one batch
const WINDOW_STEP  = 1500;
const MIN_WINDOW   = 600;
const SIMILAR      = 0.8;    // questions this similar to an existing one are rejected

// A different "angle" for each batch, so one passage can yield many different questions.
export const STYLES = [
  "key facts and definitions",
  "how and why — mechanisms and processes",
  "application: a short realistic scenario or example",
  "compare and contrast similar things",
  "numbers, lists, classifications and criteria",
  "causes, effects, risk factors and complications",
  "steps, methods, management and procedures",
  "'which of the following is NOT / EXCEPT' questions",
];

// ═════════════════════════════════════════════════════════════════════════════
// Pure helpers (no database, easy to test)
// ═════════════════════════════════════════════════════════════════════════════
// Words of 3+ letters, plus any number — so "at 12 weeks" and "at 20 weeks" count as different questions.
export const wordSet = (s) =>
  new Set((String(s || "").toLowerCase().match(/[a-z0-9]+/g) || []).filter((w) => w.length > 2 || /^\d+$/.test(w)));

export const hashOf = (s) =>
  crypto.createHash("sha1").update([...wordSet(s)].sort().join(" ")).digest("hex");

export function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  return inter / (a.size + b.size - inter);
}

export const stripLetter = (o) =>
  String(o ?? "").replace(/^\s*\(?[A-Da-d][\).:\-]\s+/, "").replace(/\s+/g, " ").trim();

// "All of the above" and friends stop making sense once options are shuffled.
const POSITIONAL = /\b(all|none|neither)\s+of\s+the\s+(above|these|options)\b|\bboth\s+\(?[a-d]\)?\s+and\s+\(?[a-d]\)?\b|\b(a|b|c|d)\s+and\s+(a|b|c|d)\s+(are|is)\b/i;
const MENTIONS_PASSAGE = /\b(according to|based on|as described in|in|from) (the|this) (passage|text|excerpt|extract|paragraph)\b/i;

/** Validate one raw question from the AI. Returns a clean object, or null if it is unusable. */
export function cleanQuestion(raw) {
  if (!raw || typeof raw.question !== "string" || !Array.isArray(raw.options)) return null;

  const questionText = raw.question.replace(/\s+/g, " ").trim();
  if (questionText.length < 15 || questionText.length > 500) return null;
  if (MENTIONS_PASSAGE.test(questionText)) return null;

  const options = raw.options.map(stripLetter);
  if (options.length !== 4) return null;
  if (options.some((o) => !o || o.length > 300 || POSITIONAL.test(o))) return null;
  if (new Set(options.map((o) => o.toLowerCase())).size !== 4) return null;

  let correctIndex = Number.isInteger(raw.correctIndex) ? raw.correctIndex : -1;
  if (correctIndex < 0 && typeof raw.correctAnswer === "string") {
    const letter = raw.correctAnswer.trim().match(/^([A-D])\b/i)?.[1]?.toUpperCase();
    correctIndex = letter ? "ABCD".indexOf(letter) : options.findIndex((o) => o.toLowerCase() === stripLetter(raw.correctAnswer).toLowerCase());
  }
  if (!(correctIndex >= 0 && correctIndex <= 3)) return null;

  return {
    questionText,
    options,
    correctIndex,
    explanation: String(raw.explanation ?? "").replace(/\s+/g, " ").trim().slice(0, 600),
  };
}

export function shuffle(arr, rnd = Math.random) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Turn a stored bank question into a quiz question: shuffled options, lettered A–D. */
export function serveQuestion(bq, rnd = Math.random) {
  const L = ["A", "B", "C", "D"];
  const order = shuffle([0, 1, 2, 3], rnd);
  return {
    questionText:  bq.questionText,
    options:       order.map((orig, pos) => `${L[pos]}. ${bq.options[orig]}`),
    correctAnswer: `${L[order.indexOf(bq.correctIndex)]}. ${bq.options[bq.correctIndex]}`,
    explanation:   bq.explanation || "",
    bankId:        bq._id,
  };
}

/**
 * Pick `count` question ids spread evenly over the chapters, preferring ones the student
 * has not seen yet. byChapter: Map<chapterIndex, id[]>, seen: Set<string>.
 * Returns { ids, repeated } where `repeated` = how many had to be re-used.
 */
export function pickBalanced(byChapter, seen, count, rnd = Math.random) {
  const chapters = [...byChapter.keys()];
  const fresh = new Map(chapters.map((c) => [c, shuffle(byChapter.get(c).filter((id) => !seen.has(String(id))), rnd)]));
  const stale = new Map(chapters.map((c) => [c, shuffle(byChapter.get(c).filter((id) => seen.has(String(id))), rnd)]));

  const picked = [];
  let repeated = 0;
  const round = (source, isStale) => {
    let progress = true;
    while (picked.length < count && progress) {
      progress = false;
      for (const c of chapters) {
        if (picked.length >= count) break;
        const arr = source.get(c);
        if (arr.length) { picked.push(arr.pop()); progress = true; if (isStale) repeated++; }
      }
    }
  };
  round(fresh, false);
  if (picked.length < count) round(stale, true);
  return { ids: shuffle(picked, rnd), repeated };
}

/** Overlapping passages of a chapter, cut at sentence boundaries. */
export function makeWindows(text) {
  const out = [];
  const t = String(text || "");
  for (let s = 0; s < t.length; s += WINDOW_STEP) {
    let chunk = t.slice(s, s + WINDOW_CHARS);
    if (s > 0) { const m = chunk.slice(0, 250).search(/[.!?]\s+[A-Z0-9]/); if (m >= 0) chunk = chunk.slice(m + 2); }
    const end = Math.max(chunk.lastIndexOf(". "), chunk.lastIndexOf("? "), chunk.lastIndexOf("! "));
    if (end > chunk.length * 0.6) chunk = chunk.slice(0, end + 1);
    chunk = chunk.trim();
    if (chunk.length >= MIN_WINDOW) out.push(chunk);
    if (s + WINDOW_CHARS >= t.length) break;
  }
  if (!out.length && t.trim().length >= 200) out.push(t.trim().slice(0, WINDOW_CHARS));
  return out;
}

const gcd = (a, b) => (b ? gcd(b, a % b) : a);
/** A fixed order that jumps around the chapter instead of going front to back. */
export function windowOrder(n) {
  if (n <= 1) return [0];
  let step = Math.max(1, Math.round(n * 0.618));
  while (gcd(step, n) !== 1) step++;
  return Array.from({ length: n }, (_, i) => (i * step) % n);
}

// ═════════════════════════════════════════════════════════════════════════════
// Background worker — one job at a time, so the AI's rate limit is shared sensibly
// ═════════════════════════════════════════════════════════════════════════════
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const queue = [];              // job ids waiting
const active = new Set();      // job ids queued or running in THIS server process
const stopFlags = new Set();   // job ids asked to stop
let working = false;
const usageWindow = [];        // { t, tokens } for the last minute

async function waitForBudget(est) {
  for (;;) {
    const now = Date.now();
    while (usageWindow.length && now - usageWindow[0].t > 60_000) usageWindow.shift();
    const used = usageWindow.reduce((a, x) => a + x.tokens, 0);
    if (!usageWindow.length || used + est <= TPM_BUDGET) return;
    await sleep(Math.min(5000, usageWindow[0].t + 60_000 - now + 100));
  }
}

function classifyError(err) {
  const msg = String(err?.message || err);
  const status = err?.status;
  if (/tokens per day|requests per day|\bTPD\b|\bRPD\b/i.test(msg))
    return { action: "pause", message: "The AI's daily limit was reached. Press Resume tomorrow, or upgrade the AI plan." };
  if (status === 401 || status === 403 || /invalid api key/i.test(msg))
    return { action: "error", message: "The AI key was rejected. Check GROQ_API_KEY on the server." };
  if (status === 413 || /request too large|reduce your message size/i.test(msg))
    return { action: "shrink", message: "Request too large for the AI limit." };
  if (status === 429 || /rate limit|try again in/i.test(msg)) {
    let wait = 30_000;
    const h = Number(err?.headers?.["retry-after"] ?? err?.headers?.get?.("retry-after"));
    if (h > 0) wait = h * 1000;
    else {
      const m = msg.match(/try again in\s+([\d.]+)\s*(ms|s|m)\b/i);
      if (m) wait = Number(m[1]) * ({ ms: 1, s: 1000, m: 60_000 }[m[2].toLowerCase()]);
    }
    return { action: "retry", waitMs: Math.min(120_000, Math.max(1000, wait)) + 500, message: "Waiting for the AI rate limit." };
  }
  return { action: "retry", waitMs: 10_000, message: msg.slice(0, 200) };
}

async function runJob(jobId) {
  const job = await BankJob.findById(jobId);
  if (!job) return;
  const { documentId, chapterIndex } = job;

  const chapter = await DocumentChapter.findOne({ documentId, index: chapterIndex }).lean();
  if (!chapter) {
    await BankJob.updateOne({ _id: jobId }, { status: "error", lastError: "Chapter text not found. Re-upload the document." });
    return;
  }
  const windows = makeWindows(chapter.text);
  if (!windows.length) {
    await BankJob.updateOne({ _id: jobId }, { status: "error", lastError: "This chapter has too little text." });
    return;
  }
  const order = windowOrder(windows.length);

  // Everything already in the bank, for duplicate checks.
  const existing = await BankQuestion.find({ documentId, chapterIndex }).select("questionText hash").lean();
  const seenHashes = new Set(existing.map((q) => q.hash));
  const seenSets = existing.map((q) => wordSet(q.questionText));

  await BankJob.updateOne({ _id: jobId }, { status: "running", lastError: "" });

  let batchNo = job.batches || 0;
  let rateRetries = 0, emptyRun = 0, shrunk = false;
  const recent = [];

  for (;;) {
    if (stopFlags.has(String(jobId))) { await BankJob.updateOne({ _id: jobId }, { status: "paused" }); return; }

    const fresh = await BankJob.findById(jobId).select("target").lean();   // target may have been raised
    const target = fresh?.target ?? job.target;
    const have = await BankQuestion.countDocuments({ documentId, chapterIndex });
    if (have >= target) { await BankJob.updateOne({ _id: jobId }, { status: "done", lastError: "" }); return; }

    const w = windows[order[batchNo % windows.length]];
    const passage = shrunk ? w.slice(0, Math.floor(w.length / 2)) : w;
    const style = STYLES[(batchNo + Math.floor(batchNo / windows.length)) % STYLES.length];
    const est = estimateBatchTokens(passage.length, BATCH_SIZE);

    await waitForBudget(est);
    if (stopFlags.has(String(jobId))) { await BankJob.updateOne({ _id: jobId }, { status: "paused" }); return; }
    usageWindow.push({ t: Date.now(), tokens: est });

    let result;
    try {
      result = await generateQuestionBatch(passage, BATCH_SIZE, { chapterTitle: chapter.title, style });
      rateRetries = 0;
    } catch (err) {
      const c = classifyError(err);
      if (c.action === "pause") { await BankJob.updateOne({ _id: jobId }, { status: "paused", lastError: c.message }); return; }
      if (c.action === "error") { await BankJob.updateOne({ _id: jobId }, { status: "error", lastError: c.message }); return; }
      if (c.action === "shrink") {
        if (shrunk) { await BankJob.updateOne({ _id: jobId }, { status: "paused", lastError: c.message }); return; }
        shrunk = true; continue;
      }
      if (++rateRetries > 6) {
        await BankJob.updateOne({ _id: jobId }, { status: "paused", lastError: `Stopped after repeated errors: ${c.message}` });
        return;
      }
      await BankJob.updateOne({ _id: jobId }, { lastError: c.message });
      await sleep(c.waitMs);
      continue;
    }
    batchNo++;

    // Validate and remove duplicates
    const accepted = [];
    let dup = 0;
    for (const raw of result.items) {
      const q = cleanQuestion(raw);
      if (!q) continue;
      const key = hashOf(q.questionText);
      const ws = wordSet(q.questionText);
      if (seenHashes.has(key) || seenSets.some((s) => jaccard(s, ws) >= SIMILAR)) { dup++; continue; }
      seenHashes.add(key); seenSets.push(ws);
      accepted.push({ documentId, chapterIndex, ...q, hash: key, style });
    }

    const room = target - have;
    const toSave = accepted.slice(0, Math.max(0, room));
    let saved = 0;
    if (toSave.length) {
      try {
        const docs = await BankQuestion.insertMany(toSave, { ordered: false });
        saved = docs.length;
      } catch (e) {
        if (e?.code === 11000 || e?.writeErrors) saved = e.insertedDocs?.length ?? e.result?.insertedCount ?? 0;   // some were duplicates the database caught
        else throw e;
      }
    }

    await BankJob.updateOne(
      { _id: jobId },
      { $inc: { generated: saved, duplicates: dup, batches: 1 }, $set: { lastError: "" } }
    );

    emptyRun = result.items.length === 0 ? emptyRun + 1 : 0;
    if (emptyRun >= 5) {
      await BankJob.updateOne({ _id: jobId }, { status: "error", lastError: "The AI keeps returning unusable answers. Try again later." });
      return;
    }
    recent.push(saved);
    if (recent.length > 6) recent.shift();
    if (recent.length === 6 && recent.reduce((a, b) => a + b, 0) < 6) {
      await BankJob.updateOne({ _id: jobId }, { status: "saturated", lastError: "" });
      return;
    }
    await sleep(200);
  }
}

async function processQueue() {
  if (working) return;
  working = true;
  try {
    while (queue.length) {
      const id = queue.shift();
      try { await runJob(id); }
      catch (e) {
        console.error("[bank] job failed:", e);
        await BankJob.updateOne({ _id: id }, { status: "error", lastError: String(e?.message || e).slice(0, 200) }).catch(() => {});
      } finally { active.delete(String(id)); stopFlags.delete(String(id)); }
    }
  } finally { working = false; }
}

/** Start (or extend / resume) the bank for each chapter. Returns the jobs. */
export async function startBank({ documentId, chapterIndexes, target, userId }) {
  const goal = Math.max(10, Math.min(BANK_MAX, Math.floor(Number(target) || 0)));
  const jobs = [];
  for (const chapterIndex of chapterIndexes) {
    const chapter = await DocumentChapter.findOne({ documentId, index: chapterIndex }).select("title").lean();
    if (!chapter) continue;
    const job = await BankJob.findOneAndUpdate(
      { documentId, chapterIndex },
      { $set: { chapterTitle: chapter.title, target: goal, createdBy: userId }, $setOnInsert: { generated: 0, duplicates: 0, batches: 0 } },
      { upsert: true, new: true }
    );
    if (!active.has(String(job._id))) {
      await BankJob.updateOne({ _id: job._id }, { status: "queued", lastError: "" });
      active.add(String(job._id));
      queue.push(job._id);
    }
    jobs.push(job);
  }
  processQueue();   // runs in the background; intentionally not awaited
  return jobs;
}

/** Ask jobs to stop; jobs still waiting in the queue stop immediately. */
export async function stopBank({ documentId, chapterIndexes }) {
  const jobs = await BankJob.find({ documentId, chapterIndex: { $in: chapterIndexes } }).select("_id").lean();
  for (const j of jobs) {
    const id = String(j._id);
    if (!active.has(id)) continue;
    stopFlags.add(id);
    const at = queue.findIndex((q) => String(q) === id);
    if (at >= 0) {
      queue.splice(at, 1); active.delete(id); stopFlags.delete(id);
      await BankJob.updateOne({ _id: j._id }, { status: "paused" });
    }
  }
}

/** Counts per chapter plus job progress. Jobs left "running" by a restarted server are marked paused. */
export async function getBankStatus(documentId, { withJobs = false } = {}) {
  const counts = await BankQuestion.aggregate([
    { $match: { documentId } },
    { $group: { _id: "$chapterIndex", n: { $sum: 1 } } },
  ]);
  const byChapter = new Map(counts.map((c) => [c._id, c.n]));

  let jobs = [];
  if (withJobs) {
    jobs = await BankJob.find({ documentId }).lean();
    for (const j of jobs) {
      if ((j.status === "running" || j.status === "queued") && !active.has(String(j._id))) {
        j.status = "paused";
        j.lastError = "The server restarted while building. Press Resume to continue.";
        await BankJob.updateOne({ _id: j._id }, { status: "paused", lastError: j.lastError });
      }
    }
  }
  const jobByChapter = new Map(jobs.map((j) => [j.chapterIndex, j]));

  const indexes = new Set([...byChapter.keys(), ...jobByChapter.keys()]);
  return [...indexes].sort((a, b) => a - b).map((chapterIndex) => {
    const j = jobByChapter.get(chapterIndex);
    return {
      chapterIndex,
      count: byChapter.get(chapterIndex) ?? 0,
      job: j ? { status: j.status, target: j.target, generated: j.generated, duplicates: j.duplicates, lastError: j.lastError || "" } : null,
    };
  });
}

/**
 * Random quiz from the bank. Returns { questions, repeated, available } or null if the bank is empty.
 * `available` = how many questions the bank holds for these chapters.
 */
export async function drawFromBank({ documentId, userId, chapterIndexes, count, rnd = Math.random }) {
  const rows = await BankQuestion.find({ documentId, chapterIndex: { $in: chapterIndexes } }).select("_id chapterIndex").lean();
  if (!rows.length) return null;
  if (rows.length < count) return { questions: [], repeated: 0, available: rows.length };

  // Questions this student already had in earlier quizzes of this document
  const seen = new Set();
  const earlier = await Quiz.find({ userId, documentId, source: "bank" }).select("questions.bankId").lean();
  for (const qz of earlier) for (const q of qz.questions || []) if (q.bankId) seen.add(String(q.bankId));

  const byChapter = new Map();
  for (const r of rows) {
    if (!byChapter.has(r.chapterIndex)) byChapter.set(r.chapterIndex, []);
    byChapter.get(r.chapterIndex).push(r._id);
  }
  const { ids, repeated } = pickBalanced(byChapter, seen, count, rnd);

  const docs = await BankQuestion.find({ _id: { $in: ids } }).lean();
  const byId = new Map(docs.map((d) => [String(d._id), d]));
  const questions = ids.map((id) => byId.get(String(id))).filter(Boolean).map((d) => serveQuestion(d, rnd));
  return { questions, repeated, available: rows.length };
}

/** Remove everything for a document (used when the document is deleted). */
export async function deleteBank(documentId) {
  await Promise.all([BankQuestion.deleteMany({ documentId }), BankJob.deleteMany({ documentId })]);
}
