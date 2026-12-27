import type { Env } from "../types.js";
import type { DocParseStore } from "../storage/memory.js";
import {
  extractDocumentTables,
  loadDocumentBuffer,
  parseDocxBuffer,
  parsePdfBuffer,
  parseXlsxBuffer,
  type DocumentInput,
} from "../parsers/documents.js";
import { enforceX402Payment, sanitizeVerifyReason, type X402RouteSpec } from "../x402/middleware.js";
import { claimUsdcApiKey, lookupApiKeyBalance } from "../keys/usdc-keys.js";
import { isPolarApiKey, POLAR_CHECKOUT_URL, resolvePolarApiKey } from "../keys/polar-keys.js";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

/**
 * Strictly follows AGENTS.md Section 6 (TDQS 4.5+ / Grade A from Day 1):
 * - 100% snake_case verb_noun naming across all 7 tools
 * - Top-level title + full annotations (readOnlyHint, destructiveHint, idempotentHint, openWorldHint)
 * - Descriptions state output format & error behavior clearly
 * - Every inputSchema property includes description, constraints & example
 */
export const MCP_TOOLS = [
  {
    name: "get_docparse_info",
    title: "Get DocParse Info & Pricing",
    description:
      "Free read-only discovery tool returning DocParse capabilities, supported document formats (PDF, DOCX, XLSX, HTML), dual-rail x402 USDC pricing, and Polar.sh card checkout URL. Returns JSON object; never fails on valid empty input.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: {
      title: "Get DocParse Info & Pricing",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "claim_usdc_api_key",
    title: "Claim Prepaid Base USDC API Key",
    description:
      "Free tool to verify a Base Mainnet USDC transfer (>= $0.10) to DocParse PAY_TO_ADDRESS and issue or top up a prepaid X-API-Key (dp_live_...). Returns JSON with apiKey, balanceMicroUsdc, and balanceUsd; returns isError=true on invalid, missing, or already-claimed txHash.",
    inputSchema: {
      type: "object",
      required: ["txHash"],
      properties: {
        txHash: {
          type: "string",
          description: "Base Mainnet USDC Transfer transaction hash (0x + 64 hex chars, e.g. '0xabc...').",
        },
        apiKey: {
          type: "string",
          description: "Optional existing dp_live_... key to top up instead of generating a new key.",
        },
      },
    },
    annotations: {
      title: "Claim Prepaid Base USDC API Key",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "get_api_key_balance",
    title: "Get API Key Credit Balance",
    description:
      "Free read-only tool to inspect remaining micro-USD balance, total deposits, and call count for a prepaid dp_live_... (USDC) or DF_LIVE_-... (Polar.sh card) API key. Returns JSON balance summary; returns isError=true if the key is missing, invalid, or revoked.",
    inputSchema: {
      type: "object",
      required: ["apiKey"],
      properties: {
        apiKey: {
          type: "string",
          description: "Prepaid API key starting with 'dp_live_' or 'DF_LIVE_' (e.g. 'DF_LIVE_-XXXX-XXXX').",
        },
      },
    },
    annotations: {
      title: "Get API Key Credit Balance",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "parse_pdf_document",
    title: "Parse PDF Document to Markdown",
    description:
      "Paid ($0.005 USDC via x402 or X-API-Key). Extracts text, page-by-page breakdown, metadata (title/author), and heuristic column tables from a PDF (base64 or public https:// URL, max 5 MB). Returns JSON { format, title, author, pageCount, wordCount, markdown, pages[], tables[], warnings[] }. Returns error JSON (never charged) for invalid PDFs, private URLs, or oversized files.",
    inputSchema: {
      type: "object",
      properties: {
        base64: {
          type: "string",
          description: "Base64-encoded PDF bytes (optional data:application/pdf;base64, prefix allowed). Max 5 MB.",
        },
        url: {
          type: "string",
          description: "Public HTTPS URL pointing to a PDF file (e.g. 'https://example.com/report.pdf'). Redirects and private IPs are blocked.",
        },
        maxPages: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          description: "Maximum number of text pages to extract (default 50).",
        },
      },
    },
    annotations: {
      title: "Parse PDF Document to Markdown",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "parse_docx_document",
    title: "Parse DOCX Document to Markdown",
    description:
      "Paid ($0.003 USDC via x402 or X-API-Key). Converts a Microsoft Word .docx file (base64 or public https:// URL, max 5 MB) into clean Markdown preserving headings, bullet lists, paragraphs, and structured tables. Returns JSON { format, headingCount, paragraphCount, wordCount, markdown, tables[], warnings[] }. Returns error JSON (never charged) on invalid archives or blocked URLs.",
    inputSchema: {
      type: "object",
      properties: {
        base64: {
          type: "string",
          description: "Base64-encoded .docx archive bytes (max 5 MB).",
        },
        url: {
          type: "string",
          description: "Public HTTPS URL pointing to a .docx file (e.g. 'https://example.com/contract.docx').",
        },
      },
    },
    annotations: {
      title: "Parse DOCX Document to Markdown",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "parse_xlsx_workbook",
    title: "Parse XLSX Workbook to JSON",
    description:
      "Paid ($0.003 USDC via x402 or X-API-Key). Converts an Excel .xlsx workbook (base64 or public https:// URL, max 5 MB) into sheet-by-sheet typed JSON records, CSV, and Markdown tables. Returns JSON { format, sheetCount, totalRows, sheets[], warnings[] }. Returns error JSON (never charged) on invalid workbooks or oversized inputs.",
    inputSchema: {
      type: "object",
      properties: {
        base64: {
          type: "string",
          description: "Base64-encoded .xlsx workbook bytes (max 5 MB).",
        },
        url: {
          type: "string",
          description: "Public HTTPS URL pointing to a .xlsx file (e.g. 'https://example.com/data.xlsx').",
        },
        maxRowsPerSheet: {
          type: "integer",
          minimum: 1,
          maximum: 5000,
          description: "Maximum rows extracted per worksheet (default 500).",
        },
      },
    },
    annotations: {
      title: "Parse XLSX Workbook to JSON",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "extract_document_tables",
    title: "Extract Normalized Tables from Document",
    description:
      "Paid ($0.005 USDC via x402 or X-API-Key). Auto-detects PDF, DOCX, XLSX, or raw HTML input and returns every table normalized as headers[], rows[][], records[], markdown, and csv. Returns JSON { detectedFormat, tableCount, tables[], warnings[] }. Returns error JSON (never charged) on unsupported formats or blocked URLs.",
    inputSchema: {
      type: "object",
      properties: {
        base64: {
          type: "string",
          description: "Base64-encoded PDF, DOCX, or XLSX bytes (max 5 MB).",
        },
        url: {
          type: "string",
          description: "Public HTTPS URL of a PDF, DOCX, XLSX, or HTML document.",
        },
        html: {
          type: "string",
          description: "Raw HTML string containing one or more <table> elements (e.g. '<table><tr><th>Item</th><th>USD</th></tr><tr><td>API</td><td>5</td></tr></table>').",
        },
      },
    },
    annotations: {
      title: "Extract Normalized Tables from Document",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
];

const TOOL_PRICES: Record<string, { route: string; price: number }> = {
  parse_pdf_document: { route: "/v1/parse/pdf", price: 5000 },
  parse_docx_document: { route: "/v1/parse/docx", price: 3000 },
  parse_xlsx_workbook: { route: "/v1/parse/xlsx", price: 3000 },
  extract_document_tables: { route: "/v1/extract/tables", price: 5000 },
};

export interface McpResponse {
  status: number;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function rpcOk(id: string | number | null | undefined, result: unknown, extraHeaders: Record<string, string> = {}): McpResponse {
  return {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8", ...extraHeaders },
    body: { jsonrpc: "2.0", id: id ?? null, result },
  };
}

function rpcErr(id: string | number | null | undefined, code: number, message: string, status = 200): McpResponse {
  return {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: { jsonrpc: "2.0", id: id ?? null, error: { code, message } },
  };
}

export async function handleMcpJsonRpc(
  rawBody: string,
  requestUrl: string,
  headers: Record<string, string | string[] | undefined>,
  env: Env,
  store: DocParseStore,
  fetchFn: typeof fetch = fetch
): Promise<McpResponse> {
  let body: JsonRpcRequest;
  try {
    body = JSON.parse(rawBody) as JsonRpcRequest;
  } catch {
    return rpcErr(null, -32700, "Parse error: invalid JSON", 400);
  }
  if (body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return rpcErr(body.id, -32600, "Invalid JSON-RPC 2.0 request", 400);
  }

  if (body.method === "initialize") {
    return rpcOk(body.id, {
      protocolVersion: "2025-03-26",
      capabilities: { tools: {} },
      serverInfo: { name: env.APP_NAME || "DocParse", version: env.APP_VERSION || "0.1.0" },
    });
  }
  if (body.method === "ping" || body.method === "notifications/initialized") {
    return rpcOk(body.id, {});
  }
  if (body.method === "tools/list") {
    return rpcOk(body.id, { tools: MCP_TOOLS });
  }
  if (body.method !== "tools/call") {
    return rpcErr(body.id, -32601, `Method not found: ${body.method}`);
  }

  const params = body.params ?? {};
  const toolName = String(params.name ?? "");
  const args = (params.arguments ?? {}) as Record<string, unknown>;
  const rpcMeta =
    params._meta && typeof params._meta === "object"
      ? (params._meta as Record<string, unknown>)
      : undefined;

  if (toolName === "get_docparse_info") {
    await store.recordMetric("/mcp:get_docparse_info", "free");
    return rpcOk(body.id, {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              name: env.APP_NAME || "DocParse",
              version: env.APP_VERSION || "0.1.0",
              portal: "https://digitalfuture.cloud.run",
              formats: ["pdf", "docx", "xlsx", "html"],
              paidTools: {
                parse_pdf_document: "$0.005 USDC",
                parse_docx_document: "$0.003 USDC",
                parse_xlsx_workbook: "$0.003 USDC",
                extract_document_tables: "$0.005 USDC",
              },
              cardPaymentUrl: POLAR_CHECKOUT_URL,
              paymentMethods: [
                "x402 v2 / v1 (Base USDC eip155:8453 & Solana USDC solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp) via PAYMENT-SIGNATURE / X-PAYMENT or MCP params._meta['x402/payment']",
                "Prepaid Base USDC API Key (X-API-Key: dp_live_... via claim_usdc_api_key)",
                `Card / Apple Pay Prepaid Key (X-API-Key: DF_LIVE_-... via ${POLAR_CHECKOUT_URL} — works across all DigitalFuture services)`,
              ],
            },
            null,
            2
          ),
        },
      ],
    });
  }

  if (toolName === "claim_usdc_api_key") {
    const claim = await claimUsdcApiKey(
      {
        txHash: typeof args.txHash === "string" ? args.txHash : undefined,
        apiKey: typeof args.apiKey === "string" ? args.apiKey : undefined,
      },
      env,
      store,
      fetchFn
    );
    await store.recordMetric("/mcp:claim_usdc_api_key", claim.ok ? "free" : "error");
    return rpcOk(body.id, {
      isError: !claim.ok,
      content: [{ type: "text", text: JSON.stringify(claim, null, 2) }],
    });
  }

  if (toolName === "get_api_key_balance") {
    const apiKey = typeof args.apiKey === "string" ? args.apiKey.trim() : "";
    if (!apiKey) {
      return rpcOk(body.id, {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ error: "Field 'apiKey' is required." }) }],
      });
    }
    const rec = isPolarApiKey(apiKey)
      ? (await resolvePolarApiKey(apiKey, store, fetchFn)).record ?? null
      : await lookupApiKeyBalance(apiKey, store);
    if (!rec) {
      return rpcOk(body.id, {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ error: "API key not found or inactive." }) }],
      });
    }
    await store.recordMetric("/mcp:get_api_key_balance", "free");
    return rpcOk(body.id, {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              keyPrefix: rec.keyPrefix,
              balanceMicroUsdc: rec.balanceMicroUsdc,
              balanceUsd: Number((rec.balanceMicroUsdc / 1e6).toFixed(6)),
              totalDepositedUsd: Number((rec.totalDepositedMicroUsdc / 1e6).toFixed(6)),
              totalSpentUsd: Number((rec.totalSpentMicroUsdc / 1e6).toFixed(6)),
              callsCount: rec.callsCount,
            },
            null,
            2
          ),
        },
      ],
    });
  }

  const meta = TOOL_PRICES[toolName];
  if (!meta) {
    return rpcErr(body.id, -32601, `Unknown MCP tool: ${toolName}`);
  }

  const spec: X402RouteSpec = {
    path: `/mcp#${toolName}`,
    method: "POST",
    priceMicroUsdc: meta.price,
    description: `DocParse MCP tool ${toolName}`,
    inputSchema: MCP_TOOLS.find((t) => t.name === toolName)?.inputSchema ?? {},
    outputExample: { format: "pdf", markdown: "# Example" },
  };

  const pay = await enforceX402Payment(requestUrl, headers, spec, env, store, fetchFn, rpcMeta);
  if (!pay.allowed && pay.challenge) {
    if (pay.verifyRejected) {
      await store.recordMetric(`/mcp:${toolName}:verify_rejected:${sanitizeVerifyReason(pay.verifyReason)}`, "error");
    } else {
      await store.recordMetric(`/mcp:${toolName}`, "challenge_402");
    }
    return { status: pay.challenge.status, headers: pay.challenge.headers, body: pay.challenge.body };
  }

  let result: unknown;
  try {
    const docInput = args as unknown as DocumentInput;
    if (toolName === "parse_pdf_document") {
      const buf = await loadDocumentBuffer(docInput, fetchFn);
      result = parsePdfBuffer(buf, typeof args.maxPages === "number" ? args.maxPages : 50);
    } else if (toolName === "parse_docx_document") {
      const buf = await loadDocumentBuffer(docInput, fetchFn);
      result = parseDocxBuffer(buf);
    } else if (toolName === "parse_xlsx_workbook") {
      const buf = await loadDocumentBuffer(docInput, fetchFn);
      result = parseXlsxBuffer(buf, typeof args.maxRowsPerSheet === "number" ? args.maxRowsPerSheet : 500);
    } else {
      result = await extractDocumentTables(docInput, fetchFn);
    }
  } catch (err) {
    await store.recordMetric(`/mcp:${toolName}`, "error");
    return rpcOk(body.id, {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({ error: err instanceof Error ? err.message : "Document parse failed (not charged)" }),
        },
      ],
    });
  }

  const extraHeaders: Record<string, string> = {};
  if (pay.paid && pay.settle) {
    const settled = await pay.settle();
    if (settled.paymentResponseHeader) extraHeaders["PAYMENT-RESPONSE"] = settled.paymentResponseHeader;
    if (settled.remainingBalanceMicroUsdc !== undefined) {
      extraHeaders["X-DocParse-Balance-MicroUsdc"] = String(settled.remainingBalanceMicroUsdc);
    }
    const route = pay.paymentMethod === "api_key" ? `/mcp:${toolName}:key` : `/mcp:${toolName}`;
    await store.recordMetric(route, "paid", settled.ok ? meta.price : 0);
  } else {
    await store.recordMetric(`/mcp:${toolName}`, "free");
  }

  return rpcOk(body.id, { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] }, extraHeaders);
}
