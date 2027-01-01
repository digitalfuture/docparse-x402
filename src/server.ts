import http, { type IncomingMessage, type ServerResponse } from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Env } from "./types.js";
import { MemoryDocParseStore, type DocParseStore } from "./storage/memory.js";
import {
  extractDocumentTables,
  loadDocumentBuffer,
  parseDocxBuffer,
  parsePdfBuffer,
  parseXlsxBuffer,
  type DocumentInput,
} from "./parsers/documents.js";
import { enforceX402Payment, sanitizeVerifyReason, type X402RouteSpec } from "./x402/middleware.js";
import { claimUsdcApiKey, extractApiKey, lookupApiKeyBalance } from "./keys/usdc-keys.js";
import { isPolarApiKey, resolvePolarApiKey } from "./keys/polar-keys.js";
import { handleMcpJsonRpc } from "./mcp/handler.js";
import {
  buildAgentCard,
  buildLlmsTxt,
  buildOpenApiJson,
  buildX402DiscoveryJson,
  renderLandingHtml,
} from "./web/landing.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAX_BODY_BYTES = 8 * 1024 * 1024; // 8 MB JSON body (allows ~5 MB base64 doc)

export const ROUTE_SPECS: Record<string, X402RouteSpec> = {
  "/v1/parse/pdf": {
    path: "/v1/parse/pdf",
    method: "POST",
    priceMicroUsdc: 5000,
    description: "Parse a PDF (base64 or https:// URL, max 5 MB) into clean Markdown, page breakdown, metadata & heuristic tables.",
    inputSchema: { type: "object", properties: { base64: { type: "string" }, url: { type: "string" }, maxPages: { type: "integer" } } },
    outputExample: { format: "pdf", pageCount: 1, markdown: "# Invoice", tables: [] },
  },
  "/v1/parse/docx": {
    path: "/v1/parse/docx",
    method: "POST",
    priceMicroUsdc: 3000,
    description: "Parse a Microsoft Word .docx (base64 or https:// URL, max 5 MB) into clean Markdown with headings, lists & tables.",
    inputSchema: { type: "object", properties: { base64: { type: "string" }, url: { type: "string" } } },
    outputExample: { format: "docx", headingCount: 1, markdown: "# Contract", tables: [] },
  },
  "/v1/parse/xlsx": {
    path: "/v1/parse/xlsx",
    method: "POST",
    priceMicroUsdc: 3000,
    description: "Parse an Excel .xlsx workbook (base64 or https:// URL, max 5 MB) into sheet-by-sheet typed JSON records, Markdown & CSV.",
    inputSchema: { type: "object", properties: { base64: { type: "string" }, url: { type: "string" }, maxRowsPerSheet: { type: "integer" } } },
    outputExample: { format: "xlsx", sheetCount: 1, totalRows: 2, sheets: [] },
  },
  "/v1/extract/tables": {
    path: "/v1/extract/tables",
    method: "POST",
    priceMicroUsdc: 5000,
    description: "Auto-detect PDF, DOCX, XLSX, or HTML and extract normalized JSON tables, Markdown, and CSV.",
    inputSchema: { type: "object", properties: { base64: { type: "string" }, url: { type: "string" }, html: { type: "string" } } },
    outputExample: { detectedFormat: "html", tableCount: 1, tables: [] },
  },
};

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key, PAYMENT-SIGNATURE, X-PAYMENT",
  "Access-Control-Expose-Headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-DocParse-Balance-MicroUsdc",
};

function sendJson(res: ServerResponse, status: number, data: unknown, extraHeaders: Record<string, string> = {}) {
  res.writeHead(status, {
    ...CORS_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    ...extraHeaders,
  });
  res.end(JSON.stringify(data, null, 2));
}

function readRawBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("Request body exceeds 8 MB limit."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function getOrigin(req: IncomingMessage, env: Env): string {
  if (env.PUBLIC_ORIGIN) return env.PUBLIC_ORIGIN.replace(/\/+$/, "");
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "localhost:8080");
  const proto = String(req.headers["x-forwarded-proto"] || (host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https"));
  return `${proto}://${host}`;
}

export interface ServerDeps {
  store?: DocParseStore;
  fetchFn?: typeof fetch;
  env?: Env;
}

export function createDocParseServer(deps: ServerDeps = {}) {
  const store = deps.store ?? new MemoryDocParseStore();
  const fetchFn = deps.fetchFn ?? fetch;
  const env: Env = deps.env ?? (process.env as unknown as Env);

  // Cache favicon if shipped next to bundle or repo root
  let faviconBuf: Buffer | null = null;
  for (const cand of [path.join(__dirname, "favicon.ico"), path.join(__dirname, "..", "favicon.ico")]) {
    if (fs.existsSync(cand)) {
      faviconBuf = fs.readFileSync(cand);
      break;
    }
  }

  return http.createServer(async (req, res) => {
    const method = (req.method || "GET").toUpperCase();
    const origin = getOrigin(req, env);
    const fullUrl = `${origin}${req.url || "/"}`;
    const urlObj = new URL(fullUrl);
    const pathname = urlObj.pathname;

    if (method === "OPTIONS") {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }

    if (method === "GET" && pathname === "/") {
      res.writeHead(200, { ...CORS_HEADERS, "Content-Type": "text/html; charset=utf-8" });
      res.end(renderLandingHtml(origin, env));
      return;
    }

    if (method === "GET" && pathname === "/favicon.ico") {
      if (faviconBuf) {
        res.writeHead(200, { ...CORS_HEADERS, "Content-Type": "image/x-icon", "Cache-Control": "public, max-age=86400" });
        res.end(faviconBuf);
      } else {
        res.writeHead(204, CORS_HEADERS);
        res.end();
      }
      return;
    }

    if (method === "GET" && pathname === "/health") {
      sendJson(res, 200, {
        status: "ok",
        name: env.APP_NAME || "DocParse",
        version: env.APP_VERSION || "0.1.0",
        x402Enabled: env.X402_ENABLED !== "false",
        formats: ["pdf", "docx", "xlsx", "html"],
        metrics: await store.getMetricsSummary(),
      });
      return;
    }

    if (method === "GET" && pathname === "/.well-known/agent.json") {
      sendJson(res, 200, buildAgentCard(origin, env));
      return;
    }

    if (method === "GET" && pathname === "/.well-known/x402.json") {
      sendJson(res, 200, buildX402DiscoveryJson(origin, env, ROUTE_SPECS));
      return;
    }

    if (method === "GET" && pathname === "/.well-known/x402") {
      sendJson(res, 200, { version: 1, resources: Object.keys(ROUTE_SPECS).map((p) => `${origin}${p}`) });
      return;
    }

    if (method === "GET" && pathname === "/.well-known/paidbybots-claim.txt") {
      res.writeHead(200, { ...CORS_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
      res.end(
        [
          "paidbybots-claim: f0492d561021ac93fa9ead144a6b63d8bb4f44a685e640ac060667585a53252b",
          "paidbybots-claim: 40ca21fdd2142f1b750608aeef6540eaca23fdb653c020b11d14a6498f1de2ec",
          "paidbybots-claim: c5f0a4b299ef16b2070755cd355fd294f1d55584a5b891e1462df18e8e29abc3",
          "paidbybots-claim: 1dee76837fd31501b4207a497aea24eaebad2d9eeae13d3cdad658b39dd0eb17",
          "",
        ].join("\n")
      );
      return;
    }

    if (method === "GET" && pathname === "/openapi.json") {
      sendJson(res, 200, buildOpenApiJson(origin, env, ROUTE_SPECS));
      return;
    }

    if (method === "GET" && pathname === "/llms.txt") {
      res.writeHead(200, { ...CORS_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
      res.end(buildLlmsTxt(origin));
      return;
    }

    if (method === "POST" && pathname === "/v1/keys/claim") {
      try {
        const body = JSON.parse(await readRawBody(req)) as { txHash?: string; apiKey?: string };
        const claim = await claimUsdcApiKey(body, env, store, fetchFn);
        await store.recordMetric("/v1/keys/claim", claim.ok ? "free" : "error");
        sendJson(res, claim.status, claim);
      } catch {
        sendJson(res, 400, { error: "Invalid JSON body" });
      }
      return;
    }

    if (method === "GET" && pathname === "/v1/keys/balance") {
      const apiKey = extractApiKey(req.headers);
      if (!apiKey) {
        sendJson(res, 401, { error: "Provide X-API-Key: dp_live_... or DF_LIVE_-... or Bearer token." });
        return;
      }
      const rec = isPolarApiKey(apiKey)
        ? (await resolvePolarApiKey(apiKey, store, fetchFn)).record ?? null
        : await lookupApiKeyBalance(apiKey, store);
      if (!rec) {
        sendJson(res, 404, { error: "API key not found or inactive." });
        return;
      }
      await store.recordMetric("/v1/keys/balance", "free");
      sendJson(res, 200, {
        keyPrefix: rec.keyPrefix,
        balanceMicroUsdc: rec.balanceMicroUsdc,
        balanceUsd: Number((rec.balanceMicroUsdc / 1e6).toFixed(6)),
        totalDepositedUsd: Number((rec.totalDepositedMicroUsdc / 1e6).toFixed(6)),
        totalSpentUsd: Number((rec.totalSpentMicroUsdc / 1e6).toFixed(6)),
        callsCount: rec.callsCount,
      });
      return;
    }

    if (method === "POST" && pathname === "/demo/parse") {
      try {
        const body = JSON.parse(await readRawBody(req)) as DocumentInput;
        if (typeof body.base64 === "string" && body.base64.length > 280_000) {
          sendJson(res, 400, { error: "Free demo is limited to 200 KB files. Use paid /v1/* endpoints for up to 5 MB." });
          return;
        }
        const out = await extractDocumentTables({ ...body, maxPages: 1, maxRowsPerSheet: 50 }, fetchFn);
        await store.recordMetric("/demo/parse", "free");
        sendJson(res, 200, out);
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : "Demo parse failed" });
      }
      return;
    }

    if (method === "POST" && pathname === "/mcp") {
      try {
        const raw = await readRawBody(req);
        const mcpRes = await handleMcpJsonRpc(raw, fullUrl, req.headers, env, store, fetchFn);
        res.writeHead(mcpRes.status, { ...CORS_HEADERS, ...mcpRes.headers });
        res.end(JSON.stringify(mcpRes.body, null, 2));
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : "MCP request failed" });
      }
      return;
    }

    const spec = ROUTE_SPECS[pathname];
    if (method === "POST" && spec) {
      const pay = await enforceX402Payment(fullUrl, req.headers, spec, env, store, fetchFn);
      if (!pay.allowed && pay.challenge) {
        if (pay.verifyRejected) {
          await store.recordMetric(`${pathname}:verify_rejected:${sanitizeVerifyReason(pay.verifyReason)}`, "error");
        } else {
          await store.recordMetric(pathname, "challenge_402");
        }
        res.writeHead(pay.challenge.status, { ...CORS_HEADERS, ...pay.challenge.headers });
        res.end(JSON.stringify(pay.challenge.body, null, 2));
        return;
      }

      let body: DocumentInput;
      try {
        body = JSON.parse(await readRawBody(req)) as DocumentInput;
      } catch {
        await store.recordMetric(pathname, "error");
        sendJson(res, 400, { error: "Invalid JSON body (not charged)" });
        return;
      }

      let result: unknown;
      try {
        if (pathname === "/v1/parse/pdf") {
          const buf = await loadDocumentBuffer(body, fetchFn);
          result = parsePdfBuffer(buf, typeof body.maxPages === "number" ? body.maxPages : 50);
        } else if (pathname === "/v1/parse/docx") {
          const buf = await loadDocumentBuffer(body, fetchFn);
          result = parseDocxBuffer(buf);
        } else if (pathname === "/v1/parse/xlsx") {
          const buf = await loadDocumentBuffer(body, fetchFn);
          result = parseXlsxBuffer(buf, typeof body.maxRowsPerSheet === "number" ? body.maxRowsPerSheet : 500);
        } else {
          result = await extractDocumentTables(body, fetchFn);
        }
      } catch (err) {
        await store.recordMetric(pathname, "error");
        sendJson(res, 400, { error: err instanceof Error ? err.message : "Parse failed (not charged)" });
        return;
      }

      const extraHeaders: Record<string, string> = {};
      if (pay.paid && pay.settle) {
        const settled = await pay.settle();
        if (settled.paymentResponseHeader) extraHeaders["PAYMENT-RESPONSE"] = settled.paymentResponseHeader;
        if (settled.remainingBalanceMicroUsdc !== undefined) {
          extraHeaders["X-DocParse-Balance-MicroUsdc"] = String(settled.remainingBalanceMicroUsdc);
        }
        const route = pay.paymentMethod === "api_key" ? `${pathname}:key` : pathname;
        await store.recordMetric(route, "paid", settled.ok ? spec.priceMicroUsdc : 0);
      } else {
        await store.recordMetric(pathname, "free");
      }
      sendJson(res, 200, result, extraHeaders);
      return;
    }

    sendJson(res, 404, { error: "Not found", docs: `${origin}/llms.txt` });
  });
}

// Start server only when executed directly (not when imported or bundled into node --test)
const isMain =
  !process.env.NODE_TEST_CONTEXT &&
  Boolean(process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url));
if (isMain) {
  const port = Number(process.env.PORT || 8080);
  const server = createDocParseServer();
  server.listen(port, "0.0.0.0", () => {
    console.log(`DocParse listening on :${port}`);
  });
}
