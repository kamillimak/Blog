/**
 * Generuje codzienny briefing AI/IT (content/daily-news/{data}/{data}.md).
 *
 * Pipeline (darmowe tiery, bez Perplexity):
 *  1. Tavily Search API wyszukuje świeże newsy (1 zapytanie PL + 1 zapytanie świat).
 *  2. Skrypt odrzuca kandydatów z niedziałającymi URL-ami.
 *  3. Gemini wybiera dokładnie 3 newsy (1 Polska + 2 Świat) WYŁĄCZNIE spośród
 *     kandydatów i pisze polskie podsumowania. URL i nazwa źródła są brane
 *     z wyniku Tavily po candidateId, więc model nie może wymyślić adresu.
 *
 * Wymagane zmienne środowiskowe:
 *  - TAVILY_API_KEY  (darmowy plan: 1000 kredytów/mies., 1 kredyt = 1 wyszukiwanie)
 *  - GEMINI_API_KEY  (darmowy tier modeli Flash)
 * Opcjonalnie:
 *  - GEMINI_MODEL    (domyślnie "gemini-2.5-flash", jak w server.ts)
 *  - FORCE_REGENERATE=1, aby nadpisać istniejący briefing na dziś
 *
 * Uruchamiane przez .github/workflows/daily-news.yml (cron).
 * Można też odpalić ręcznie: npm run generate:daily-news
 */

import { mkdir, writeFile, access } from "node:fs/promises";
import path from "node:path";
import { GoogleGenAI } from "@google/genai";

const TAVILY_URL = "https://api.tavily.com/search";
const DEFAULT_GEMINI_MODEL = "gemini-2.5-flash";
const URL_TIMEOUT_MS = 8000;
const MAX_RESULTS_PER_QUERY = 8;
const LOOKBACK_DAYS = 2;

type Category = "Polska" | "Świat";

interface Candidate {
  id: number;
  category: Category;
  title: string;
  url: string;
  content: string;
  publishedDate: string | null;
  score: number;
}

interface BriefingItem {
  title: string;
  category: Category;
  summary: string;
  eventDate: string;
  eventNote: string;
  sourceLabel: string;
  sourceUrl: string;
}

interface GeminiItem {
  candidateId: number;
  title: string;
  summary: string;
  eventDate: string;
  eventNote: string;
}

const ITEM_SCHEMA = {
  type: "object",
  properties: {
    items: {
      type: "array",
      minItems: 3,
      maxItems: 3,
      items: {
        type: "object",
        properties: {
          candidateId: { type: "integer" },
          title: { type: "string" },
          summary: { type: "string" },
          eventDate: { type: "string" },
          eventNote: { type: "string" },
        },
        required: ["candidateId", "title", "summary", "eventDate", "eventNote"],
      },
    },
  },
  required: ["items"],
};

function getWarsawDateParts(): { iso: string; humanPl: string } {
  const now = new Date();
  const iso = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Warsaw",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now); // sv-SE locale => YYYY-MM-DD

  const humanPl = new Intl.DateTimeFormat("pl-PL", {
    timeZone: "Europe/Warsaw",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(now);

  return { iso, humanPl };
}

function shiftIsoDate(iso: string, days: number): string {
  const date = new Date(`${iso}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

async function isUrlAlive(url: string): Promise<boolean> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), URL_TIMEOUT_MS);
  try {
    let res = await fetch(url, {
      method: "HEAD",
      redirect: "follow",
      signal: controller.signal,
      headers: { "User-Agent": "Mozilla/5.0 (compatible; DziennikBudowyBot/1.0)" },
    });
    if (!res.ok && (res.status === 405 || res.status === 403 || res.status === 404)) {
      res = await fetch(url, {
        method: "GET",
        redirect: "follow",
        signal: controller.signal,
        headers: { "User-Agent": "Mozilla/5.0 (compatible; DziennikBudowyBot/1.0)" },
      });
    }
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

interface TavilyResult {
  title?: string;
  url?: string;
  content?: string;
  score?: number;
  published_date?: string;
}

async function searchTavily(
  apiKey: string,
  query: string,
  startDate: string,
  endDate: string,
): Promise<TavilyResult[]> {
  const res = await fetch(TAVILY_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      query,
      topic: "news",
      search_depth: "basic",
      max_results: MAX_RESULTS_PER_QUERY,
      start_date: startDate,
      end_date: endDate,
      include_answer: false,
      include_raw_content: false,
    }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Tavily API error ${res.status}: ${body}`);
  }

  const data = (await res.json()) as { results?: TavilyResult[] };
  return data.results ?? [];
}

async function collectCandidates(tavilyKey: string, iso: string): Promise<Candidate[]> {
  const startDate = shiftIsoDate(iso, -LOOKBACK_DAYS);
  const queries: { category: Category; query: string }[] = [
    {
      category: "Polska",
      query: "sztuczna inteligencja AI IT Polska najnowsze wiadomości technologia",
    },
    {
      category: "Świat",
      query: "artificial intelligence AI technology IT latest news",
    },
  ];

  const seenUrls = new Set<string>();
  const candidates: Candidate[] = [];

  for (const { category, query } of queries) {
    const results = await searchTavily(tavilyKey, query, startDate, iso);
    for (const result of results) {
      const url = result.url?.trim();
      const title = result.title?.trim();
      const content = result.content?.trim();
      if (!url || !title || !content || seenUrls.has(url)) continue;
      seenUrls.add(url);
      candidates.push({
        id: candidates.length + 1,
        category,
        title,
        url,
        content: content.slice(0, 1200),
        publishedDate: result.published_date?.slice(0, 10) ?? null,
        score: result.score ?? 0,
      });
    }
  }

  // Zostaw tylko kandydatów, których źródło faktycznie odpowiada.
  const alive = await Promise.all(
    candidates.map(async (candidate) => ({
      candidate,
      alive: await isUrlAlive(candidate.url),
    })),
  );
  const verified = alive.filter((entry) => entry.alive).map((entry) => entry.candidate);

  const polish = verified.filter((c) => c.category === "Polska").length;
  const world = verified.filter((c) => c.category === "Świat").length;
  if (polish < 1 || world < 2) {
    throw new Error(
      `Za mało zweryfikowanych kandydatów z Tavily (Polska: ${polish}, Świat: ${world}). ` +
        "Sprawdź klucz TAVILY_API_KEY i spróbuj ponownie później.",
    );
  }

  return verified;
}

function stripToJson(text: string): string {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) return fenced[1].trim();
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first !== -1 && last !== -1) return text.slice(first, last + 1);
  return text.trim();
}

function sourceLabelFromUrl(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

async function generateItems(
  geminiKey: string,
  model: string,
  iso: string,
  candidates: Candidate[],
): Promise<BriefingItem[]> {
  const candidateList = candidates
    .map(
      (c) =>
        `[${c.id}] Kategoria: ${c.category}\nTytuł: ${c.title}\nData publikacji: ${c.publishedDate ?? "nieznana"}\nTreść: ${c.content}`,
    )
    .join("\n\n");

  const prompt = `Dzisiaj jest ${iso}. Poniżej masz listę kandydatów na newsy AI/IT z ostatnich ${LOOKBACK_DAYS} dni, znalezionych przez wyszukiwarkę.

Wybierz DOKŁADNIE 3 newsy: 1 z kategorii "Polska" i 2 z kategorii "Świat". Wybieraj wyłącznie spośród kandydatów z listy, odwołując się do nich przez candidateId.

WYMAGANIA KRYTYCZNE:
- Nie wymyślaj faktów spoza treści kandydata. Jeśli treść czegoś nie mówi, nie dopisuj tego.
- title: polski, rzeczowy tytuł bez clickbaitu (możesz przetłumaczyć/przeredagować tytuł kandydata).
- summary: 2-3 zdania konkretnych faktów po polsku, tylko na podstawie treści kandydata.
- eventDate: data zdarzenia w formacie YYYY-MM-DD; jeśli kandydat podaje datę publikacji, użyj jej, w przeciwnym razie użyj ${iso}.
- eventNote: krótki opis wydarzenia, pół zdania, po polsku.
- Trzy wybrane newsy muszą dotyczyć różnych wydarzeń.

KANDYDACI:

${candidateList}`;

  const client = new GoogleGenAI({ apiKey: geminiKey });
  const response = await client.models.generateContent({
    model,
    contents: prompt,
    config: {
      systemInstruction:
        "Jesteś researcherem newsroomu technologicznego. Pracujesz wyłącznie na dostarczonych źródłach i odpowiadasz po polsku.",
      responseMimeType: "application/json",
      responseJsonSchema: ITEM_SCHEMA,
      temperature: 0.3,
    },
  });

  const text = response.text ?? "";
  const parsed = JSON.parse(stripToJson(text)) as { items?: GeminiItem[] };
  if (!parsed.items || !Array.isArray(parsed.items) || parsed.items.length !== 3) {
    throw new Error("Gemini nie zwróciło dokładnie 3 newsów.");
  }

  const byId = new Map(candidates.map((c) => [c.id, c]));
  const usedIds = new Set<number>();
  const items: BriefingItem[] = parsed.items.map((item) => {
    const candidate = byId.get(item.candidateId);
    if (!candidate) {
      throw new Error(`Gemini wybrało nieistniejącego kandydata: ${item.candidateId}`);
    }
    if (usedIds.has(candidate.id)) {
      throw new Error(`Gemini wybrało kandydata ${candidate.id} więcej niż raz.`);
    }
    usedIds.add(candidate.id);

    if (!item.title?.trim() || !item.summary?.trim() || !item.eventNote?.trim()) {
      throw new Error(`Gemini zwróciło niekompletny news dla kandydata ${candidate.id}.`);
    }
    const eventDate = /^\d{4}-\d{2}-\d{2}$/.test(item.eventDate) ? item.eventDate : iso;

    return {
      title: item.title.trim(),
      category: candidate.category,
      summary: item.summary.trim(),
      eventDate,
      eventNote: item.eventNote.trim(),
      sourceLabel: sourceLabelFromUrl(candidate.url),
      sourceUrl: candidate.url,
    };
  });

  const polish = items.filter((i) => i.category === "Polska").length;
  const world = items.filter((i) => i.category === "Świat").length;
  if (polish !== 1 || world !== 2) {
    throw new Error(
      `Nieprawidłowy podział kategorii (Polska: ${polish}, Świat: ${world}), oczekiwano 1/2.`,
    );
  }

  // Polska na górze, potem świat - jak w dotychczasowych briefingach.
  return items.sort((a, b) => (a.category === b.category ? 0 : a.category === "Polska" ? -1 : 1));
}

function renderMarkdown(iso: string, humanPl: string, items: BriefingItem[]): string {
  const polishCount = items.filter((item) => item.category === "Polska").length;
  const worldCount = items.filter((item) => item.category === "Świat").length;

  const blocks = items
    .map((item, index) => {
      const n = index + 1;
      return `## ${n}. ${item.title}

- **Kategoria:** ${item.category}
- **Podsumowanie:** ${item.summary}
- **Data publikacji:** ${iso}
- **Data zdarzenia:** ${item.eventDate} — ${item.eventNote}
- **Źródło:** ${item.sourceLabel}
- **URL:** ${item.sourceUrl}`;
    })
    .join("\n\n");

  return `# Codzienny briefing AI i IT — ${humanPl}

Status: **APPROVED**

Podział geograficzny: **Polska ${polishCount} / Świat ${worldCount}**. Briefing podsumowujący najważniejsze wydarzenia w obszarze IT i AI w dniu dzisiejszym.

${blocks}
`;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const tavilyKey = process.env.TAVILY_API_KEY;
  const geminiKey = process.env.GEMINI_API_KEY;
  const model = process.env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL;

  if (!tavilyKey) {
    throw new Error("Brak TAVILY_API_KEY w zmiennych środowiskowych.");
  }
  if (!geminiKey) {
    throw new Error("Brak GEMINI_API_KEY w zmiennych środowiskowych.");
  }

  const { iso, humanPl } = getWarsawDateParts();
  const outDir = path.join(process.cwd(), "content", "daily-news", iso);
  const outFile = path.join(outDir, `${iso}.md`);

  if (!process.env.FORCE_REGENERATE && (await fileExists(outFile))) {
    console.log(`ℹ️  Briefing na ${iso} już istnieje (${outFile}). Pomijam. (Ustaw FORCE_REGENERATE=1 by nadpisać.)`);
    return;
  }

  console.log(`🔎 Szukam newsów na ${iso} (Tavily)...`);
  const candidates = await collectCandidates(tavilyKey, iso);
  console.log(`📰 Zweryfikowani kandydaci: ${candidates.length}`);

  console.log(`✍️  Generuję briefing (Gemini ${model})...`);
  const items = await generateItems(geminiKey, model, iso, candidates);

  const markdown = renderMarkdown(iso, humanPl, items);

  await mkdir(outDir, { recursive: true });
  await writeFile(outFile, markdown, "utf-8");

  console.log(`✅ Zapisano ${outFile}`);
  items.forEach((item) => console.log(`   - [${item.category}] ${item.title} -> ${item.sourceUrl}`));
}

main().catch((err) => {
  console.error("❌ Generowanie briefingu nie powiodło się:", err);
  process.exit(1);
});
