export type QueryIntent = "specific" | "summary" | "metrics" | "technologies";

const SUMMARY_RE =
  /\b(summarize|summarise|summary|overview|highlights|takeaways|tl;?dr)\b|\b(key\s+points|main\s+points|main\s+topics|topics\s+covered)\b|\bwhat\s+(?:is|are)\s+(?:this|these|the)\s+(?:document|documents|pdf|pdfs|file|files|report|reports|paper|papers)\s+about\b|\bwhat\s+does\s+(?:this|the)\s+(?:document|pdf|file|report|paper)\s+(?:cover|say|contain|discuss|mean)\b|\b(?:tell\s+me\s+about|explain)\s+(?:this|the)\s+(?:document|documents|pdf|file|report|paper)\b/i;

const METRICS_RE = /\b(?:numbers|dates|metrics|figures|statistics|stats|measurements|kpis)\b/i;

const TECH_RE =
  /\b(?:technologies|tech\s+stack|tools|methods|methodologies|frameworks|libraries|skills|software|systems)\b/i;

/** Classifies broad exploratory prompts that rely on meta-vocabulary rather than literal document terms. */
export function classifyQueryIntent(question: string): QueryIntent {
  const q = question.trim();
  if (METRICS_RE.test(q)) return "metrics";
  if (TECH_RE.test(q)) return "technologies";
  if (SUMMARY_RE.test(q)) return "summary";
  return "specific";
}

/** Counts distinct numeric, date, percentage, currency, and ratio cues in a text snippet. */
export function countMetricCues(text: string): number {
  const matches = text.match(
    /(?:\$\s*\d[\d,.]*|\d+(?:\.\d+)?\s*(?:%|percent|months?|years?|days?|hours?|minutes?|ms|s|wh|w|kg)\b|\b\d+(?:\.\d+)?\s*\/\s*\d+(?:\.\d+)?|\b\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{4}\b|\bq[1-4]\s+\d{4}\b|\b\d{4}\b|\b\d+(?:\.\d+)?)/gi,
  );
  return matches ? matches.length : 0;
}

/** Counts distinct technical terms, frameworks, protocols, versions, and tools in a text snippet. */
export function countTechCues(text: string): number {
  const matches = text.match(
    /\b(?:api|apis|rest|restful|http|https|sql|postgresql|postgres|mysql|sqlite|redis|chromadb|pinecone|pgvector|vector|embedding|embeddings|rag|llm|openai|anthropic|python|javascript|typescript|node\.?js|express\.?js|django|fastapi|react|next\.?js|html5?|css3?|tailwind|docker|aws|vercel|git|github|aes-?256|ocr|pymupdf|unpdf|drizzle|framework|library|sdk|router|hashing|validation|authentication|frontend|backend|full-?stack|ats|sla|aws|json|sse|jwt|eu-west-1)\b|[a-z0-9-]+\.(?:js|ts|py)\b|[a-z0-9-]+\/[a-z0-9._-]{3,}|\bv?\d+\.\d+(?:\.\d+)?\b/gi,
  );
  return matches ? matches.length : 0;
}
