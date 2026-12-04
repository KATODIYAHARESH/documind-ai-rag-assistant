import type { Embedder } from "./embeddings";
import { classifyQueryIntent, countMetricCues, countTechCues, type QueryIntent } from "./intent";
import { NOT_FOUND_ANSWER } from "./prompt";
import type { Passage } from "./retriever";
import { bigrams, splitSentences, tokenize } from "./tokenize";

interface Sentence {
  text: string;
  rawText: string;
  label: string;
  documentId: string;
  passageScore: number;
  score: number;
}

/** Minimum share of question terms (IDF-weighted) a sentence must contain to be quoted. */
const MIN_LEXICAL_LOCAL = 0.3;
const MIN_LEXICAL_REMOTE = 0.3;
const MAX_SEGMENT_CHARS = 360;

function dot(a: number[], b: number[]): number {
  let sum = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) sum += a[i] * b[i];
  return sum;
}

function isComparative(question: string): boolean {
  return /\b(compare|comparison|difference|differences|both|versus|vs\.?|contrast|similar|each)\b/i.test(question);
}

/** Removes an ALL-CAPS heading that PDF extraction glued to the start of a sentence. */
function stripHeading(text: string): { display: string; stripped: string } {
  const m = text.match(/^((?:(?:[A-Z0-9][A-Z0-9&/'’.-]*|-)\s+){2,})(?=[A-Z][a-z])/);
  if (!m) return { display: text, stripped: "" };
  const display = text.slice(m[0].length).trim();
  return display.length >= 24 ? { display, stripped: m[0].trim() } : { display: text, stripped: "" };
}

function sliceWords(text: string, maxChars = 320): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  let buf = "";
  for (const w of words) {
    if (buf && buf.length + 1 + w.length > maxChars) {
      out.push(buf);
      buf = w;
    } else {
      buf = buf ? `${buf} ${w}` : w;
    }
  }
  if (buf) out.push(buf);
  return out;
}

/**
 * Splits passage text into quote-sized segments. Normal prose sentences are kept intact;
 * oversized unpunctuated blocks (tables, report cards, bullet lists) are split on section
 * headings, bullet separators, or word boundaries so content is never silently dropped.
 */
function extractSegments(passageText: string): string[] {
  const segments: string[] = [];
  for (const raw of splitSentences(passageText)) {
    const trimmed = raw.trim();
    if (trimmed.length < 24) continue;
    if (trimmed.length <= MAX_SEGMENT_CHARS) {
      segments.push(trimmed);
      continue;
    }
    const parts = trimmed
      .split(/\s*(?:·|;)\s*|\s+(?=(?:[A-Z]{2,}(?:\s+[A-Z&/.-]{2,}){1,5})\s+[A-Z0-9])/)
      .map((p) => p.trim())
      .filter(Boolean);
    let buf = "";
    for (const part of parts) {
      if (part.length > MAX_SEGMENT_CHARS) {
        if (buf.length >= 24) segments.push(buf);
        buf = "";
        segments.push(...sliceWords(part, 320));
        continue;
      }
      if (buf && buf.length + 3 + part.length > MAX_SEGMENT_CHARS) {
        if (buf.length >= 24) segments.push(buf);
        buf = part;
      } else {
        buf = buf ? `${buf} · ${part}` : part;
      }
    }
    if (buf.length >= 24) segments.push(buf);
  }
  return segments;
}

function formatDisplay(rawText: string, queryTokenSet: Set<string>): string {
  const { display, stripped } = stripHeading(rawText);
  if (!stripped) return rawText;
  const headingTokens = tokenize(stripped);
  const keepHeading = headingTokens.some((t) => queryTokenSet.has(t));
  return keepHeading ? rawText : display;
}

function intentSegmentScore(text: string, intent: QueryIntent, lexicalScore: number, passageScore: number, index: number): number {
  const basePrior = 0.5 * Math.min(1, passageScore);
  if (intent === "metrics") {
    const cues = countMetricCues(text);
    return (cues > 0 ? Math.min(1, 0.25 + cues * 0.12) : 0) + 0.35 * lexicalScore + basePrior;
  }
  if (intent === "technologies") {
    const cues = countTechCues(text);
    return (cues > 0 ? Math.min(1, 0.25 + cues * 0.14) : 0) + 0.35 * lexicalScore + basePrior;
  }
  // Summary / overview: prefer informative, medium-length segments and earlier document flow.
  const lengthScore = text.length >= 60 ? 0.35 : 0.15;
  const infoBonus = Math.min(0.25, (countMetricCues(text) + countTechCues(text)) * 0.04);
  const positionBonus = Math.max(0, 0.2 - index * 0.02);
  return lengthScore + infoBonus + positionBonus + 0.35 * lexicalScore + basePrior;
}

/**
 * Grounded extractive answering used when no LLM API key is configured.
 * Selects the sentences from the retrieved passages that best match the question
 * (IDF-weighted term coverage, or intent-aware cue extraction for broad summary/metrics/tech
 * prompts) and quotes them verbatim with citations.
 */
export async function extractiveAnswer(question: string, passages: Passage[], embedder: Embedder): Promise<string> {
  if (!passages.length) return NOT_FOUND_ANSWER;

  const queryTokens = tokenize(question);
  if (!queryTokens.length) return NOT_FOUND_ANSWER;
  const queryTokenSet = new Set(queryTokens);
  const queryBigrams = new Set(bigrams(queryTokens));
  const intent = classifyQueryIntent(question);

  const collected: Array<Omit<Sentence, "score">> = [];
  const seen = new Set<string>();
  for (const passage of passages) {
    for (const rawText of extractSegments(passage.text)) {
      if (rawText.length < 24 || rawText.length > 700) continue;
      const key = rawText.toLowerCase().slice(0, 140);
      if (seen.has(key)) continue;
      seen.add(key);
      collected.push({
        text: formatDisplay(rawText, queryTokenSet),
        rawText,
        label: passage.label,
        documentId: passage.documentId,
        passageScore: passage.score,
      });
    }
  }
  if (!collected.length) return NOT_FOUND_ANSWER;

  const sentenceTokens = collected.map((s) => tokenize(s.rawText));
  const documentFrequency = new Map<string, number>();
  for (const tokens of sentenceTokens) {
    for (const token of new Set(tokens)) documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
  }
  const idf = (token: string) => Math.log(1 + collected.length / (1 + (documentFrequency.get(token) ?? 0)));
  const totalWeight = queryTokens.reduce((sum, token) => sum + idf(token), 0) || 1;

  const lexical = collected.map((_sentence, i) => {
    const tokens = sentenceTokens[i];
    const present = new Set(tokens);
    let matched = 0;
    for (const token of queryTokens) if (present.has(token)) matched += idf(token);
    let bigramHits = 0;
    for (let j = 0; j + 1 < tokens.length; j++) {
      if (queryBigrams.has(`${tokens[j]} ${tokens[j + 1]}`)) bigramHits++;
    }
    return Math.min(1, matched / totalWeight + 0.15 * bigramHits);
  });

  let semantic: number[] | null = null;
  if (embedder.provider !== "local") {
    const [queryVector] = await embedder.embed([question]);
    const vectors = await embedder.embed(collected.map((s) => s.rawText));
    semantic = vectors.map((vector) => {
      const norm = Math.sqrt(dot(vector, vector)) || 1;
      return dot(vector, queryVector) / norm;
    });
  }

  const scored: Sentence[] = collected.map((sentence, i) => {
    if (intent !== "specific") {
      return {
        ...sentence,
        score: intentSegmentScore(sentence.text, intent, lexical[i], sentence.passageScore, i),
      };
    }
    const base = semantic ? 0.5 * lexical[i] + 0.5 * Math.max(0, semantic[i]) : lexical[i];
    return { ...sentence, score: base + 0.5 * Math.min(1, sentence.passageScore) };
  });

  const minLexical = embedder.provider === "local" ? MIN_LEXICAL_LOCAL : MIN_LEXICAL_REMOTE;
  const eligible =
    intent === "specific"
      ? scored.filter((_s, i) => lexical[i] >= minLexical)
      : intent === "metrics"
        ? scored.filter((s, i) => countMetricCues(s.text) > 0 || lexical[i] >= minLexical)
        : intent === "technologies"
          ? scored.filter((s, i) => countTechCues(s.text) > 0 || lexical[i] >= minLexical)
          : scored;

  if (!eligible.length) return NOT_FOUND_ANSWER;

  const documents = new Set(passages.map((p) => p.documentId));
  const multiDocSpread = (isComparative(question) || intent !== "specific") && documents.size > 1;
  const limit = intent !== "specific" || multiDocSpread ? 4 : 2;
  const perDocument = new Map<string, number>();
  const picked: Sentence[] = [];
  const take = (sentence: Sentence) => {
    picked.push(sentence);
    perDocument.set(sentence.documentId, (perDocument.get(sentence.documentId) ?? 0) + 1);
  };

  const byScore = [...eligible].sort((a, b) => b.score - a.score);
  if (multiDocSpread) {
    for (const documentId of documents) {
      if (picked.length >= limit) break;
      const best = byScore.find((s) => s.documentId === documentId);
      if (best) take(best);
    }
  }
  const perDocCap = intent !== "specific" && documents.size === 1 ? limit : 2;
  for (const sentence of byScore) {
    if (picked.length >= limit) break;
    if (picked.includes(sentence)) continue;
    if ((perDocument.get(sentence.documentId) ?? 0) >= perDocCap) continue;
    take(sentence);
  }

  picked.sort((a, b) => Number(a.label.slice(1)) - Number(b.label.slice(1)));
  const bullets = picked.map((s) => `- ${s.text} [${s.label}]`);
  const header = picked.length === 1 ? "According to the uploaded documents:" : "From the uploaded documents:";
  return `${header}\n\n${bullets.join("\n\n")}`;
}
