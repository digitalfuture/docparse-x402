import type { Env } from "../types.js";
import type { X402RouteSpec } from "../x402/middleware.js";
import {
  DEFAULT_ASSET_BASE,
  DEFAULT_FACILITATOR,
  DEFAULT_NETWORK_BASE,
  DEFAULT_PAY_TO_BASE,
  DEFAULT_SOLANA_ASSET,
  DEFAULT_SOLANA_NETWORK,
  DEFAULT_SOLANA_PAY_TO,
} from "../x402/middleware.js";
import { POLAR_CHECKOUT_URL } from "../keys/polar-keys.js";

export function buildAgentCard(origin: string, env: Env): Record<string, unknown> {
  return {
    name: env.APP_NAME || "DocParse",
    description:
      "Deterministic PDF, DOCX, XLSX & HTML parser turning documents and spreadsheets into clean Markdown and normalized JSON/CSV tables for AI agents. Dual-rail x402 v2 (Base & Solana USDC) and Polar.sh card credits.",
    url: origin,
    version: env.APP_VERSION || "0.1.0",
    protocols: {
      mcp: `${origin}/mcp`,
      prepaidUsdcApiKeys: {
        claim: `${origin}/v1/keys/claim`,
        balance: `${origin}/v1/keys/balance`,
        payTo: env.PAY_TO_ADDRESS || DEFAULT_PAY_TO_BASE,
        minDepositUsd: 0.1,
      },
      x402: {
        version: 2,
        discovery: `${origin}/.well-known/x402.json`,
        network: env.X402_NETWORK || DEFAULT_NETWORK_BASE,
        asset: env.X402_ASSET || DEFAULT_ASSET_BASE,
      },
    },
    capabilities: { streaming: false, pushNotifications: false, stateTransitionHistory: false },
    skills: [
      { id: "parse-pdf", name: "PDF to Markdown & Heuristic Tables", endpoint: `${origin}/v1/parse/pdf`, priceUsd: 0.005 },
      { id: "parse-docx", name: "DOCX to Markdown & Tables", endpoint: `${origin}/v1/parse/docx`, priceUsd: 0.003 },
      { id: "parse-xlsx", name: "XLSX Workbook to JSON & CSV", endpoint: `${origin}/v1/parse/xlsx`, priceUsd: 0.003 },
      { id: "extract-tables", name: "Auto-Detect Document Table Extractor", endpoint: `${origin}/v1/extract/tables`, priceUsd: 0.005 },
    ],
  };
}

export function buildX402DiscoveryJson(origin: string, env: Env, specs: Record<string, X402RouteSpec>) {
  return {
    x402Version: 2,
    provider: {
      name: env.APP_NAME || "DocParse",
      website: "https://digitalfuture.cloud.run",
      repository: "https://github.com/digitalfuture/docparse-x402",
      mcp: `${origin}/mcp`,
      agentCard: `${origin}/.well-known/agent.json`,
      tags: ["pdf", "docx", "xlsx", "markdown", "tables", "documents", "x402", "mcp"],
    },
    facilitator: env.X402_FACILITATOR_URL || DEFAULT_FACILITATOR,
    payTo: env.PAY_TO_ADDRESS || DEFAULT_PAY_TO_BASE,
    network: env.X402_NETWORK || DEFAULT_NETWORK_BASE,
    asset: env.X402_ASSET || DEFAULT_ASSET_BASE,
    networks: [
      { network: env.X402_NETWORK || DEFAULT_NETWORK_BASE, asset: env.X402_ASSET || DEFAULT_ASSET_BASE, payTo: env.PAY_TO_ADDRESS || DEFAULT_PAY_TO_BASE },
      { network: DEFAULT_SOLANA_NETWORK, asset: DEFAULT_SOLANA_ASSET, payTo: env.SOLANA_PAY_TO_ADDRESS || DEFAULT_SOLANA_PAY_TO },
    ],
    endpoints: Object.values(specs).map((r) => ({
      url: `${origin}${r.path}`,
      method: r.method,
      priceUsd: (r.priceMicroUsdc / 1_000_000).toFixed(3),
      amount: String(r.priceMicroUsdc),
      description: r.description,
    })),
  };
}

export function buildOpenApiJson(origin: string, env: Env, specs: Record<string, X402RouteSpec>) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const r of Object.values(specs)) {
    paths[r.path] = {
      [r.method.toLowerCase()]: {
        operationId: r.path.replace(/^\/+|\/+$/g, "").replace(/[^a-zA-Z0-9]+/g, "_"),
        summary: r.description.slice(0, 100),
        description: r.description,
        requestBody: { required: true, content: { "application/json": { schema: r.inputSchema } } },
        responses: {
          "200": { description: "Parsed document result", content: { "application/json": { schema: { type: "object" }, example: r.outputExample } } },
          "402": { description: "Payment Required (x402 v2 Base & Solana USDC, or Polar.sh DF_LIVE_ API key)" },
        },
        "x-payment-info": {
          protocols: [{ x402: {} }],
          price: { mode: "fixed", currency: "USD", amount: (r.priceMicroUsdc / 1_000_000).toFixed(3) },
        },
      },
    };
  }
  return {
    openapi: "3.1.0",
    info: {
      title: env.APP_NAME || "DocParse",
      version: env.APP_VERSION || "0.1.0",
      description: "Convert PDF, DOCX, XLSX & HTML documents into clean Markdown and normalized JSON/CSV tables for AI agents.",
      contact: { name: "DigitalFuture", email: "contact@pulauberapi.workers.dev", url: "https://digitalfuture.cloud.run" },
    },
    servers: [{ url: origin }],
    paths,
  };
}

export function buildLlmsTxt(origin: string): string {
  return `# DocParse — PDF, DOCX, XLSX & HTML to Markdown/Tables API for AI Agents

> Zero-dependency Node.js document parser running on Google Cloud Run. Converts PDF, DOCX, XLSX & HTML into clean Markdown, JSON records, and CSV tables. Never charged on errors.

## Discovery & Free Demo
- Portal: https://digitalfuture.cloud.run
- OpenAPI 3.1.0: ${origin}/openapi.json
- x402 Manifest: ${origin}/.well-known/x402.json
- A2A Agent Card: ${origin}/.well-known/agent.json
- Remote MCP Server: ${origin}/mcp
- Free Demo (HTML tables or <= 200 KB file): POST ${origin}/demo/parse

## Paid Endpoints (x402 v2 Base & Solana USDC or Polar.sh DF_LIVE_ key)
- POST ${origin}/v1/parse/pdf ($0.005): PDF -> Markdown, pages[], heuristic tables[].
- POST ${origin}/v1/parse/docx ($0.003): DOCX -> Markdown (headings, lists, tables).
- POST ${origin}/v1/parse/xlsx ($0.003): XLSX -> sheet-by-sheet JSON records, Markdown, CSV.
- POST ${origin}/v1/extract/tables ($0.005): Auto-detect PDF/DOCX/XLSX/HTML -> normalized tables[].

## Payment Options
- Card / Apple Pay (Polar.sh, $5 / $10 / $20): ${POLAR_CHECKOUT_URL}
- Base Mainnet USDC (eip155:8453): ${DEFAULT_PAY_TO_BASE}
- Solana Mainnet USDC (solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp): ${DEFAULT_SOLANA_PAY_TO}
`;
}

export function renderLandingHtml(origin: string, env: Env): string {
  const version = env.APP_VERSION || "0.1.0";
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="color-scheme" content="dark" />
  <title>DocParse — PDF, DOCX, XLSX &amp; HTML to Markdown API | DigitalFuture</title>
  <link rel="icon" type="image/x-icon" href="/favicon.ico" />
  <style>
    :root { --bg: #0b0f17; --card: #121826; --border: #232d42; --text: #e6edf7; --muted: #94a3b8; --cyan: #38bdf8; --ok: #22c55e; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: ui-sans-serif, system-ui, sans-serif; background: var(--bg); color: var(--text); line-height: 1.55; }
    .wrap { max-width: 960px; margin: 0 auto; padding: 40px 20px 72px; }
    .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; background: rgba(56,189,248,0.12); color: var(--cyan); border: 1px solid rgba(56,189,248,0.3); }
    h1 { font-size: 2.2rem; margin: 14px 0 8px; }
    .sub { color: var(--muted); max-width: 720px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 14px; margin: 24px 0; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 18px; }
    .card h3 { margin: 0 0 6px; font-size: 1rem; }
    .price { color: var(--ok); font-weight: 700; font-size: 0.9rem; margin-bottom: 6px; }
    .card p { margin: 0; color: var(--muted); font-size: 0.87rem; }
    .cta { margin: 20px 0; padding: 18px 20px; border: 1px solid #334155; border-radius: 12px; background: rgba(15,23,42,0.85); display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 14px; }
    .btn { display: inline-block; padding: 10px 18px; border-radius: 8px; background: var(--cyan); color: #05111d; font-weight: 700; text-decoration: none; border: 0; cursor: pointer; }
    .links { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 16px; }
    .links a { color: var(--cyan); text-decoration: none; font-size: 0.9rem; border: 1px solid var(--border); padding: 6px 12px; border-radius: 8px; background: var(--card); }
    textarea { width: 100%; min-height: 130px; background: #070a10; color: var(--text); border: 1px solid var(--border); border-radius: 10px; padding: 12px; font-family: ui-monospace, monospace; font-size: 0.84rem; }
    pre { background: #070a10; border: 1px solid var(--border); border-radius: 10px; padding: 14px; overflow-x: auto; font-size: 0.82rem; color: #cbd5e1; }
  </style>
</head>
<body>
  <div class="wrap">
    <span class="badge">DigitalFuture · Cloud Run · x402 v2 (Base &amp; Solana USDC) · MCP v${version}</span>
    <h1>DocParse</h1>
    <p class="sub">Convert PDF, DOCX, XLSX &amp; HTML documents into clean Markdown, typed JSON records, and CSV tables for autonomous AI agents. Zero external API dependencies, SSRF-hardened, never charged on errors.</p>
    <div class="cta">
      <div style="max-width:560px">
        <div style="font-weight:700;color:#f8fafc;margin-bottom:4px">Buy Prepaid API Credits by Card ($5 / $10 / $20)</div>
        <div style="font-size:13px;color:#94a3b8">Visa, Mastercard, or Apple Pay via Polar.sh — instant <code>X-API-Key: DF_LIVE_-...</code> valid across all DigitalFuture REST &amp; Remote MCP services.</div>
      </div>
      <a class="btn" href="${POLAR_CHECKOUT_URL}" target="_blank" rel="noopener">Buy Credits →</a>
    </div>
    <div class="links">
      <a href="https://digitalfuture.cloud.run">← DigitalFuture Hub</a>
      <a href="/openapi.json">openapi.json</a>
      <a href="/.well-known/x402.json">x402.json</a>
      <a href="/.well-known/agent.json">agent.json</a>
      <a href="/llms.txt">llms.txt</a>
      <a href="/health">Health</a>
      <a href="https://github.com/digitalfuture/docparse-x402">GitHub</a>
    </div>
    <div class="grid">
      <div class="card"><h3>POST /v1/parse/pdf</h3><div class="price">$0.005 USDC / doc</div><p>PDF text streams, page breakdown, title/author metadata &amp; heuristic table detection.</p></div>
      <div class="card"><h3>POST /v1/parse/docx</h3><div class="price">$0.003 USDC / doc</div><p>Word .docx headings, lists, paragraphs &amp; embedded tables to clean Markdown.</p></div>
      <div class="card"><h3>POST /v1/parse/xlsx</h3><div class="price">$0.003 USDC / doc</div><p>Excel .xlsx worksheets to typed JSON records, Markdown tables &amp; CSV.</p></div>
      <div class="card"><h3>POST /v1/extract/tables</h3><div class="price">$0.005 USDC / doc</div><p>Auto-detect PDF, DOCX, XLSX, or HTML and return normalized headers, rows &amp; records.</p></div>
    </div>
    <h2>Try Free Demo (HTML Tables or &lt;= 200 KB)</h2>
    <textarea id="demoIn">{"html":"&lt;table&gt;&lt;tr&gt;&lt;th&gt;Service&lt;/th&gt;&lt;th&gt;Price&lt;/th&gt;&lt;/tr&gt;&lt;tr&gt;&lt;td&gt;DocParse PDF&lt;/td&gt;&lt;td&gt;$0.005&lt;/td&gt;&lt;/tr&gt;&lt;tr&gt;&lt;td&gt;DocParse XLSX&lt;/td&gt;&lt;td&gt;$0.003&lt;/td&gt;&lt;/tr&gt;&lt;/table&gt;"}</textarea>
    <p><button class="btn" onclick="run()">Extract Tables (Free Demo)</button></p>
    <pre id="out" hidden></pre>
    <p class="sub" style="margin-top:28px">Remote MCP: <code>POST ${origin}/mcp</code> (7 <code>verb_noun</code> annotated tools).</p>
  </div>
  <script>
    async function run() {
      const out = document.getElementById("out");
      out.hidden = false;
      out.textContent = "Parsing...";
      try {
        const res = await fetch("/demo/parse", { method: "POST", headers: { "Content-Type": "application/json" }, body: document.getElementById("demoIn").value });
        out.textContent = JSON.stringify(await res.json(), null, 2);
      } catch (e) { out.textContent = "Error: " + e.message; }
    }
  </script>
</body>
</html>`;
}
