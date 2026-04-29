#!/usr/bin/env node
/**
 * mcp-webscraper — production-ready MCP server for web scraping.
 *
 * Tools:
 *   - scrape_url          fetch a URL → markdown | html | json | text
 *   - scrape_structured   extract via CSS-selector schema
 *   - scrape_batch        many URLs in parallel
 *   - search_and_scrape   web search (DuckDuckGo) + scrape top N
 *
 * Static pages use cheerio + fetch. JS-heavy pages auto-fall back to a
 * headless Chromium via playwright (lazy-loaded; install browser binary
 * separately via `npx playwright install chromium`).
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import * as cheerio from "cheerio";
import TurndownService from "turndown";

const TIMEOUT_MS = parseInt(process.env.SCRAPER_TIMEOUT ?? "30000", 10);
const MAX_CONCURRENT = parseInt(process.env.SCRAPER_MAX_CONCURRENT ?? "5", 10);
const USER_AGENT =
  process.env.SCRAPER_USER_AGENT ??
  "Mozilla/5.0 (compatible; mcp-webscraper/0.1)";

const turndown = new TurndownService({
  headingStyle: "atx",
  codeBlockStyle: "fenced",
  bulletListMarker: "-",
});
turndown.remove(["script", "style", "noscript"]);

type FetchResult = { html: string; status: number; finalUrl: string };
type RenderMode = "auto" | "static" | "dynamic";
type OutputFormat = "markdown" | "html" | "json" | "text";

let _pwModule: typeof import("playwright") | null = null;
let _browser: import("playwright").Browser | null = null;

async function getBrowser(): Promise<import("playwright").Browser> {
  if (_browser) return _browser;
  if (!_pwModule) {
    try {
      _pwModule = await import("playwright");
    } catch {
      throw new Error(
        "Dynamic rendering requires playwright. Install browsers: npx playwright install chromium",
      );
    }
  }
  _browser = await _pwModule.chromium.launch({ headless: true });
  return _browser;
}

async function closeBrowser(): Promise<void> {
  if (!_browser) return;
  try {
    await _browser.close();
  } catch {
    /* noop */
  }
  _browser = null;
}

async function fetchStatic(url: string): Promise<FetchResult> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
      },
      signal: ctrl.signal,
      redirect: "follow",
    });
    return { html: await res.text(), status: res.status, finalUrl: res.url };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchDynamic(url: string, waitFor?: string): Promise<FetchResult> {
  const browser = await getBrowser();
  const context = await browser.newContext({ userAgent: USER_AGENT });
  const page = await context.newPage();
  try {
    const response = await page.goto(url, {
      waitUntil: "networkidle",
      timeout: TIMEOUT_MS,
    });
    if (waitFor) await page.waitForSelector(waitFor, { timeout: TIMEOUT_MS });
    return {
      html: await page.content(),
      status: response?.status() ?? 0,
      finalUrl: page.url(),
    };
  } finally {
    await context.close();
  }
}

function looksJsRendered(html: string): boolean {
  const $ = cheerio.load(html);
  $("script, style, noscript, template").remove();
  const bodyText = $("body").text().replace(/\s+/g, " ").trim();
  if (bodyText.length < 200) return true;
  const hasSpaRoot = $("#root, #app, #__next, [data-reactroot]").length > 0;
  return hasSpaRoot && bodyText.length < 500;
}

async function scrape(
  url: string,
  render: RenderMode,
  waitFor?: string,
): Promise<FetchResult> {
  if (render === "dynamic") return fetchDynamic(url, waitFor);
  const result = await fetchStatic(url);
  if (render === "static") return result;
  if (looksJsRendered(result.html)) {
    try {
      return await fetchDynamic(url, waitFor);
    } catch {
      return result;
    }
  }
  return result;
}

function htmlToMarkdown(html: string): string {
  const $ = cheerio.load(html);
  $(
    "script, style, noscript, nav, footer, header, aside, iframe, form, " +
      ".ad, .ads, .advertisement, [role=navigation], [role=banner], [role=contentinfo]",
  ).remove();
  const main = $("main, article, [role=main]").first();
  return turndown.turndown((main.length ? main.html() : $("body").html()) ?? "").trim();
}

function htmlToText(html: string): string {
  const $ = cheerio.load(html);
  $("script, style, noscript").remove();
  return ($("body").text() || $.root().text()).replace(/\s+/g, " ").trim();
}

function htmlToJson(html: string, url: string) {
  const $ = cheerio.load(html);
  const meta = (n: string) =>
    $(`meta[name="${n}"]`).attr("content") ??
    $(`meta[property="${n}"]`).attr("content") ??
    null;
  return {
    url,
    title: $("title").first().text().trim() || $("h1").first().text().trim(),
    description: meta("description") ?? meta("og:description"),
    canonical: $('link[rel="canonical"]').attr("href") ?? null,
    og: { title: meta("og:title"), image: meta("og:image"), type: meta("og:type") },
    headings: {
      h1: $("h1").map((_, el) => $(el).text().trim()).get(),
      h2: $("h2").map((_, el) => $(el).text().trim()).get().slice(0, 50),
    },
    links: $("a[href]")
      .map((_, el) => ({ text: $(el).text().trim(), href: $(el).attr("href") }))
      .get()
      .filter((l) => l.text && l.href)
      .slice(0, 100),
    images: $("img[src]")
      .map((_, el) => ({ alt: $(el).attr("alt") ?? "", src: $(el).attr("src") }))
      .get()
      .slice(0, 50),
  };
}

function format(html: string, url: string, output: OutputFormat): string {
  if (output === "html") return html;
  if (output === "text") return htmlToText(html);
  if (output === "json") return JSON.stringify(htmlToJson(html, url), null, 2);
  return htmlToMarkdown(html);
}

async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(Math.max(limit, 1), items.length) },
    async () => {
      while (cursor < items.length) {
        const i = cursor++;
        results[i] = await fn(items[i], i);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

const renderSchema = z
  .enum(["auto", "static", "dynamic"])
  .default("auto")
  .describe(
    "auto = static fetch, fall back to headless browser if page looks JS-rendered. " +
      "static = always cheerio + fetch. dynamic = always headless Chromium.",
  );
const formatSchema = z.enum(["markdown", "html", "json", "text"]).default("markdown");

const errorContent = (msg: string) => ({
  content: [{ type: "text" as const, text: `Error: ${msg}` }],
  isError: true,
});
const textContent = (text: string) => ({ content: [{ type: "text" as const, text }] });

const server = new McpServer({ name: "mcp-webscraper", version: "0.1.0" });

server.tool(
  "scrape_url",
  "Fetch a single URL and return its content as markdown, raw HTML, structured JSON metadata, or plain text. Auto-detects JS-rendered pages and falls back to a headless browser when needed.",
  {
    url: z.string().url(),
    output_format: formatSchema,
    render: renderSchema,
    wait_for: z
      .string()
      .optional()
      .describe("CSS selector to wait for before reading the page (dynamic mode only)."),
  },
  async ({ url, output_format, render, wait_for }) => {
    try {
      const { html, status, finalUrl } = await scrape(url, render, wait_for);
      if (status >= 400) return errorContent(`HTTP ${status} fetching ${finalUrl}`);
      return textContent(format(html, finalUrl, output_format));
    } catch (err) {
      return errorContent((err as Error).message);
    }
  },
);

const fieldSchema = z.union([
  z.string().describe("Bare CSS selector — text content extracted."),
  z.object({
    selector: z.string().describe("CSS selector"),
    attr: z.string().optional().describe("Attribute to extract (e.g. 'href'). Defaults to text."),
    multiple: z.boolean().default(false).describe("Return all matches as an array."),
  }),
]);

server.tool(
  "scrape_structured",
  "Scrape a URL using a user-defined schema. Each field maps a name to a CSS selector (or { selector, attr, multiple }). Returns one JSON object with extracted values.",
  {
    url: z.string().url(),
    schema: z
      .record(z.string(), fieldSchema)
      .describe("Map of field name → CSS selector or { selector, attr?, multiple? }."),
    render: renderSchema,
  },
  async ({ url, schema, render }) => {
    try {
      const { html } = await scrape(url, render);
      const $ = cheerio.load(html);
      const out: Record<string, unknown> = {};
      for (const [key, def] of Object.entries(schema)) {
        const spec =
          typeof def === "string"
            ? { selector: def, multiple: false, attr: undefined as string | undefined }
            : def;
        const els = $(spec.selector);
        const extract = (i: number) => {
          const el = els.eq(i);
          return spec.attr ? (el.attr(spec.attr) ?? null) : el.text().trim();
        };
        out[key] = spec.multiple
          ? els.map((i) => extract(i)).get()
          : els.length
            ? extract(0)
            : null;
      }
      return textContent(JSON.stringify(out, null, 2));
    } catch (err) {
      return errorContent((err as Error).message);
    }
  },
);

server.tool(
  "scrape_batch",
  "Scrape many URLs in parallel (bounded by SCRAPER_MAX_CONCURRENT). Returns one entry per input URL; failures are reported inline rather than aborting the whole batch.",
  {
    urls: z.array(z.string().url()).min(1).max(50),
    output_format: formatSchema,
    render: renderSchema,
  },
  async ({ urls, output_format, render }) => {
    const results = await runWithConcurrency(urls, MAX_CONCURRENT, async (url) => {
      try {
        const { html, status, finalUrl } = await scrape(url, render);
        if (status >= 400) return { url, error: `HTTP ${status}` };
        return { url: finalUrl, content: format(html, finalUrl, output_format) };
      } catch (err) {
        return { url, error: (err as Error).message };
      }
    });
    return textContent(JSON.stringify(results, null, 2));
  },
);

async function searchDuckDuckGo(query: string, n: number): Promise<string[]> {
  const searchUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const { html } = await fetchStatic(searchUrl);
  const $ = cheerio.load(html);
  const links: string[] = [];
  $("a.result__a, a.result__url").each((_, el) => {
    let href = $(el).attr("href");
    if (!href) return;
    const m = href.match(/[?&]uddg=([^&]+)/);
    if (m) href = decodeURIComponent(m[1]);
    if (!/^https?:\/\//i.test(href)) return;
    if (!links.includes(href)) links.push(href);
  });
  return links.slice(0, n);
}

server.tool(
  "search_and_scrape",
  "Search the web (via DuckDuckGo's HTML endpoint, no API key required) and scrape the top N results in parallel. Returns the query and the scraped content for each result.",
  {
    query: z.string().min(1),
    num_results: z.number().int().min(1).max(20).default(5),
    output_format: formatSchema,
    render: renderSchema,
  },
  async ({ query, num_results, output_format, render }) => {
    try {
      const urls = await searchDuckDuckGo(query, num_results);
      if (urls.length === 0) {
        return textContent(
          JSON.stringify(
            { query, results: [], note: "No results from search engine." },
            null,
            2,
          ),
        );
      }
      const results = await runWithConcurrency(urls, MAX_CONCURRENT, async (url) => {
        try {
          const { html, status, finalUrl } = await scrape(url, render);
          if (status >= 400) return { url, error: `HTTP ${status}` };
          return { url: finalUrl, content: format(html, finalUrl, output_format) };
        } catch (err) {
          return { url, error: (err as Error).message };
        }
      });
      return textContent(JSON.stringify({ query, results }, null, 2));
    } catch (err) {
      return errorContent((err as Error).message);
    }
  },
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write("mcp-webscraper running on stdio\n");
}

const shutdown = async (signal: string) => {
  process.stderr.write(`\n${signal} received, shutting down\n`);
  await closeBrowser();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

main().catch((err) => {
  process.stderr.write(`Fatal: ${(err as Error).stack ?? err}\n`);
  process.exit(1);
});
