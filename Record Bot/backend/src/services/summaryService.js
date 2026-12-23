/**
 * backend/src/services/summaryService.js
 * Generates structured meeting summaries & action items from .txt / .vtt transcripts.
 * Supports:
 *   - 'gemini' (GEMINI_API_KEY)
 *   - 'openai' (OPENAI_API_KEY)
 *   - 'ollama' (OLLAMA_URL, defaults to http://localhost:11434)
 *   - 'extractive' (zero-dependency local fallback when no AI provider is configured)
 */

const fs = require('fs');
const path = require('path');

const ACTION_PATTERNS = [
  /\b(action item|todo|to-do|follow up|follow-up|next step|deadline|due by|assigned to)\b/i,
  /\b(will|need to|needs to|should|must|please)\s+[a-z]+\b/i,
];

function stripVttFormatting(text) {
  return text
    .replace(/^WEBVTT.*$/gm, '')
    .replace(/^\d{2}:\d{2}(?::\d{2})?\.\d{3}\s*-->\s*\d{2}:\d{2}(?::\d{2})?\.\d{3}.*$/gm, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function buildExtractiveSummary(transcriptText) {
  const cleaned = stripVttFormatting(transcriptText);
  const lines = cleaned
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !/^\d+$/.test(l));

  if (lines.length === 0) {
    return {
      provider: 'extractive',
      summary: 'Transcript is empty.',
      keyPoints: [],
      actionItems: [],
      speakers: [],
      wordCount: 0,
    };
  }

  const speakersSet = new Set();
  const actionItems = [];
  const wordFreq = new Map();
  const stopWords = new Set([
    'the', 'and', 'for', 'that', 'this', 'with', 'have', 'from', 'are', 'was',
    'were', 'but', 'not', 'you', 'your', 'will', 'can', 'just', 'like', 'about',
    'what', 'when', 'where', 'they', 'their', 'there', 'been', 'into', 'also',
    'very', 'some', 'more', 'then', 'than', 'only', 'over', 'such', 'here',
  ]);

  const contentSentences = [];
  for (const line of lines) {
    const speakerMatch = line.match(/^(?:\[[^\]]+\]\s*)?([A-Za-z][A-Za-z .'-]{1,40}):\s+(.+)$/);
    const body = speakerMatch ? speakerMatch[2].trim() : line;
    if (speakerMatch) {
      speakersSet.add(speakerMatch[1].trim());
    }
    if (body.length < 15) continue;

    contentSentences.push({ raw: line, body });

    if (ACTION_PATTERNS.some((re) => re.test(body)) && actionItems.length < 10) {
      actionItems.push(body);
    }

    const words = body.toLowerCase().match(/[a-z]{4,}/g) || [];
    for (const w of words) {
      if (!stopWords.has(w)) {
        wordFreq.set(w, (wordFreq.get(w) || 0) + 1);
      }
    }
  }

  const scored = contentSentences
    .map((s) => {
      const words = s.body.toLowerCase().match(/[a-z]{4,}/g) || [];
      const score = words.reduce((acc, w) => acc + (wordFreq.get(w) || 0), 0) / Math.max(words.length, 1);
      return { text: s.body, score };
    })
    .sort((a, b) => b.score - a.score);

  const keyPoints = [];
  const seen = new Set();
  for (const item of scored) {
    const key = item.text.toLowerCase().slice(0, 50);
    if (seen.has(key)) continue;
    seen.add(key);
    keyPoints.push(item.text);
    if (keyPoints.length >= 5) break;
  }

  const wordCount = cleaned.split(/\s+/).filter(Boolean).length;
  return {
    provider: 'extractive',
    summary: keyPoints.slice(0, 3).join(' ') || cleaned.slice(0, 300),
    keyPoints,
    actionItems,
    speakers: [...speakersSet],
    wordCount,
  };
}

function buildPrompt(transcriptText) {
  const snippet = stripVttFormatting(transcriptText).slice(0, 24000);
  return (
    'Summarize the following meeting transcript. Respond ONLY with valid JSON matching ' +
    '{"summary": string, "keyPoints": string[], "actionItems": string[], "speakers": string[]}.\n\n' +
    snippet
  );
}

function parseJsonResponse(rawText) {
  const jsonMatch = rawText.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error('Provider did not return JSON');
  const parsed = JSON.parse(jsonMatch[0]);
  return {
    summary: String(parsed.summary || ''),
    keyPoints: Array.isArray(parsed.keyPoints) ? parsed.keyPoints.map(String) : [],
    actionItems: Array.isArray(parsed.actionItems) ? parsed.actionItems.map(String) : [],
    speakers: Array.isArray(parsed.speakers) ? parsed.speakers.map(String) : [],
  };
}

const PROVIDER_TIMEOUT_MS = 30_000;

async function generateWithGemini(transcriptText, apiKey, model = 'gemini-2.0-flash') {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    body: JSON.stringify({
      contents: [{ parts: [{ text: buildPrompt(transcriptText) }] }],
      generationConfig: { responseMimeType: 'application/json' },
    }),
  });
  if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`);
  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  return { provider: 'gemini', model, ...parseJsonResponse(text) };
}

async function generateWithOpenAI(transcriptText, apiKey, model = 'gpt-4o-mini') {
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    body: JSON.stringify({
      model,
      response_format: { type: 'json_object' },
      messages: [{ role: 'user', content: buildPrompt(transcriptText) }],
    }),
  });
  if (!res.ok) throw new Error(`OpenAI HTTP ${res.status}`);
  const data = await res.json();
  const text = data?.choices?.[0]?.message?.content || '';
  return { provider: 'openai', model, ...parseJsonResponse(text) };
}

async function generateWithOllama(transcriptText, baseUrl = 'http://localhost:11434', model = 'llama3.2') {
  const res = await fetch(`${baseUrl.replace(/\/$/, '')}/api/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    body: JSON.stringify({
      model,
      prompt: buildPrompt(transcriptText),
      stream: false,
      format: 'json',
    }),
  });
  if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
  const data = await res.json();
  return { provider: 'ollama', model, ...parseJsonResponse(data?.response || '') };
}

/**
 * Generates a structured summary from transcript text using the configured AI provider,
 * falling back to local extractive summarization if no API key/provider is available.
 */
async function summarizeTranscriptText(transcriptText, aiConfig = {}) {
  const provider = (aiConfig.provider || process.env.AI_PROVIDER || 'auto').toLowerCase();
  const geminiKey = aiConfig.geminiApiKey || process.env.GEMINI_API_KEY || '';
  const openaiKey = aiConfig.openaiApiKey || process.env.OPENAI_API_KEY || '';
  const ollamaUrl = aiConfig.ollamaUrl || process.env.OLLAMA_URL || '';

  try {
    if ((provider === 'gemini' || provider === 'auto') && geminiKey) {
      return await generateWithGemini(transcriptText, geminiKey, aiConfig.model);
    }
    if ((provider === 'openai' || provider === 'auto') && openaiKey) {
      return await generateWithOpenAI(transcriptText, openaiKey, aiConfig.model);
    }
    if (provider === 'ollama' && ollamaUrl) {
      return await generateWithOllama(transcriptText, ollamaUrl, aiConfig.model);
    }
  } catch (err) {
    console.warn(`[SummaryService] Provider "${provider}" failed, falling back to extractive:`, err.message);
  }

  return buildExtractiveSummary(transcriptText);
}

/**
 * Summarizes a transcript file inside downloadDir and caches the JSON alongside it.
 */
async function summarizeTranscriptFile(downloadDir, filename, aiConfig = {}) {
  const safeName = path.basename(filename);
  const fullPath = path.join(downloadDir, safeName);
  if (!fs.existsSync(fullPath)) {
    const err = new Error(`Transcript file not found: ${safeName}`);
    err.status = 404;
    throw err;
  }

  const content = fs.readFileSync(fullPath, 'utf-8');
  const result = await summarizeTranscriptText(content, aiConfig);
  const record = {
    sourceFile: safeName,
    generatedAt: new Date().toISOString(),
    ...result,
  };

  const summaryPath = path.join(downloadDir, `${safeName}.summary.json`);
  try {
    fs.writeFileSync(summaryPath, JSON.stringify(record, null, 2), 'utf-8');
  } catch {}

  return record;
}

module.exports = {
  stripVttFormatting,
  buildExtractiveSummary,
  summarizeTranscriptText,
  summarizeTranscriptFile,
};
