import test from "node:test";
import assert from "node:assert/strict";
import { deflateRawSync, deflateSync } from "node:zlib";
import { createDocParseServer } from "../src/server.js";
import { MemoryDocParseStore } from "../src/storage/memory.js";
import type { Env } from "../src/types.js";

function buildZip(entries: Array<{ name: string; content: string | Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const raw = Buffer.isBuffer(e.content) ? e.content : Buffer.from(e.content, "utf8");
    const comp = deflateRawSync(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, comp);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(0, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    centralParts.push(cd, nameBuf);

    offset += local.length + nameBuf.length + comp.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function buildSyntheticPdf(): Buffer {
  const content = [
    "BT",
    "/F1 12 Tf",
    "(Quarterly Revenue Report) Tj T*",
    "(Item) -900 (Q3) -900 (Q4) TJ",
    "(API Calls) -900 (1200) -900 (3400) TJ",
    "(Revenue) -900 ($12.00) -900 ($34.00) TJ",
    "ET",
  ].join("\n");
  const compressed = deflateSync(Buffer.from(content, "latin1"));
  const header = Buffer.from(
    "%PDF-1.4\n1 0 obj << /Title (Q4 Summary) /Author (DigitalFuture) >> endobj\n" +
      `2 0 obj << /Filter /FlateDecode /Length ${compressed.length} >>\nstream\n`,
    "latin1"
  );
  const footer = Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1");
  return Buffer.concat([header, compressed, footer]);
}

function buildSyntheticDocx(): Buffer {
  const docXml = `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Master Service Agreement</w:t></w:r></w:p>
    <w:p><w:r><w:t>All payments settle in USDC on Base or Solana.</w:t></w:r></w:p>
    <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/></w:numPr></w:pPr><w:r><w:t>Zero cold starts</w:t></w:r></w:p>
    <w:tbl>
      <w:tr><w:tc><w:p><w:r><w:t>Plan</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>USD</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr><w:tc><w:p><w:r><w:t>Starter</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>5</w:t></w:r></w:p></w:tc></w:tr>
    </w:tbl>
  </w:body>
</w:document>`;
  return buildZip([{ name: "word/document.xml", content: docXml }]);
}

function buildSyntheticXlsx(): Buffer {
  const workbook = `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="Pricing" sheetId="1" r:id="rId1"/></sheets>
</workbook>`;
  const rels = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Target="worksheets/sheet1.xml"/>
</Relationships>`;
  const shared = `<?xml version="1.0" encoding="UTF-8"?>
<sst><si><t>Service</t></si><si><t>PriceUSD</t></si><si><t>Active</t></si><si><t>DocParse</t></si></sst>`;
  const sheet1 = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet><sheetData>
  <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row>
  <row r="2"><c r="A2" t="s"><v>3</v></c><c r="B2"><v>0.005</v></c><c r="C2" t="b"><v>1</v></c></row>
</sheetData></worksheet>`;
  return buildZip([
    { name: "xl/workbook.xml", content: workbook },
    { name: "xl/_rels/workbook.xml.rels", content: rels },
    { name: "xl/sharedStrings.xml", content: shared },
    { name: "xl/worksheets/sheet1.xml", content: sheet1 },
  ]);
}

async function startTestServer(env: Env, fetchFn?: typeof fetch) {
  const store = new MemoryDocParseStore();
  const server = createDocParseServer({ store, env, fetchFn });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  return {
    base: `http://127.0.0.1:${addr.port}`,
    store,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const TEST_ENV: Env = {
  APP_NAME: "DocParse",
  APP_VERSION: "0.1.0",
  X402_ENABLED: "true",
  PAY_TO_ADDRESS: "0x09E9519dC2b8492E5A272945e15d70199B8aF6B4",
  X402_FACILITATOR_URL: "https://facilitator.test",
};

test("Public discovery endpoints (/, /health, /openapi.json, /.well-known/x402, /llms.txt)", async () => {
  const srv = await startTestServer(TEST_ENV);
  try {
    const rHome = await fetch(`${srv.base}/`);
    assert.equal(rHome.status, 200);
    assert.match(await rHome.text(), /DocParse/);

    const rHealth = await fetch(`${srv.base}/health`);
    assert.equal(rHealth.status, 200);
    assert.equal(((await rHealth.json()) as { status: string }).status, "ok");

    const rOas = await fetch(`${srv.base}/openapi.json`);
    const oas = (await rOas.json()) as { openapi: string; info: { contact: { email: string } }; paths: Record<string, { post: Record<string, unknown> }> };
    assert.equal(oas.openapi, "3.1.0");
    assert.ok(oas.info.contact.email.includes("@"));
    assert.ok("x-payment-info" in oas.paths["/v1/parse/pdf"].post);

    const rX402 = await fetch(`${srv.base}/.well-known/x402`);
    const x402 = (await rX402.json()) as { resources: string[] };
    assert.equal(x402.resources.length, 4);

    const rLlms = await fetch(`${srv.base}/llms.txt`);
    assert.equal(rLlms.status, 200);
    assert.match(await rLlms.text(), /\/v1\/parse\/pdf/);
  } finally {
    await srv.close();
  }
});

test("PDF, DOCX, XLSX, HTML parsers and SSRF blocking", async () => {
  const srv = await startTestServer({ ...TEST_ENV, X402_ENABLED: "false" });
  try {
    // 1. PDF
    const pdfRes = await fetch(`${srv.base}/v1/parse/pdf`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ base64: buildSyntheticPdf().toString("base64") }),
    });
    assert.equal(pdfRes.status, 200);
    const pdf = (await pdfRes.json()) as { title: string; author: string; pageCount: number; markdown: string; tables: unknown[] };
    assert.equal(pdf.title, "Q4 Summary");
    assert.equal(pdf.author, "DigitalFuture");
    assert.equal(pdf.pageCount, 1);
    assert.match(pdf.markdown, /Quarterly Revenue Report/);
    assert.ok(pdf.tables.length >= 1);

    // 2. DOCX
    const docxRes = await fetch(`${srv.base}/v1/parse/docx`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ base64: buildSyntheticDocx().toString("base64") }),
    });
    assert.equal(docxRes.status, 200);
    const docx = (await docxRes.json()) as { headingCount: number; markdown: string; tables: Array<{ records: Array<Record<string, string>> }> };
    assert.equal(docx.headingCount, 1);
    assert.match(docx.markdown, /# Master Service Agreement/);
    assert.match(docx.markdown, /- Zero cold starts/);
    assert.equal(docx.tables[0].records[0].Plan, "Starter");

    // 3. XLSX
    const xlsxRes = await fetch(`${srv.base}/v1/parse/xlsx`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ base64: buildSyntheticXlsx().toString("base64") }),
    });
    assert.equal(xlsxRes.status, 200);
    const xlsx = (await xlsxRes.json()) as { sheetCount: number; sheets: Array<{ name: string; records: Array<Record<string, unknown>> }> };
    assert.equal(xlsx.sheetCount, 1);
    assert.equal(xlsx.sheets[0].name, "Pricing");
    assert.equal(xlsx.sheets[0].records[0].Service, "DocParse");
    assert.equal(xlsx.sheets[0].records[0].PriceUSD, 0.005);
    assert.equal(xlsx.sheets[0].records[0].Active, true);

    // 4. HTML auto-detect via /demo/parse
    const htmlRes = await fetch(`${srv.base}/demo/parse`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ html: "<table><tr><th>Item</th><th>USD</th></tr><tr><td>API</td><td>5</td></tr></table>" }),
    });
    assert.equal(htmlRes.status, 200);
    const html = (await htmlRes.json()) as { detectedFormat: string; tableCount: number; tables: Array<{ records: Array<Record<string, string>> }> };
    assert.equal(html.detectedFormat, "html");
    assert.equal(html.tableCount, 1);
    assert.equal(html.tables[0].records[0].Item, "API");

    // 5. SSRF block
    const ssrfRes = await fetch(`${srv.base}/v1/parse/pdf`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://169.254.169.254/latest/meta-data/" }),
    });
    assert.equal(ssrfRes.status, 400);
    assert.match(((await ssrfRes.json()) as { error: string }).error, /SSRF/i);
  } finally {
    await srv.close();
  }
});

test("Pure x402 v2 dual-rail challenge (Base + Solana, no maxAmountRequired) and Polar DF_LIVE_ key debit", async () => {
  let polarCalls = 0;
  const mockFetch: typeof fetch = async (input, init) => {
    const u = String(input);
    if (u.includes("api.polar.sh/v1/customer-portal/license-keys/validate")) {
      polarCalls += 1;
      const body = JSON.parse(String(init?.body || "{}")) as { key?: string };
      if (body.key === "DF_LIVE_-TEST-DP") {
        return new Response(
          JSON.stringify({
            id: "lk_dp_1",
            customer_id: "cust_1",
            benefit_id: "264ca6aa-96c5-4e1b-8a08-b2554665327d",
            display_key: "DF_LIVE_-****-DP",
            status: "granted",
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ status: "revoked", benefit_id: "264ca6aa-96c5-4e1b-8a08-b2554665327d" }), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  const srv = await startTestServer(TEST_ENV, mockFetch);
  try {
    // 1. 402 dual-rail check
    const c = await fetch(`${srv.base}/v1/parse/pdf`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(c.status, 402);
    assert.ok(c.headers.get("payment-required"));
    const cj = (await c.json()) as { x402Version: number; accepts: Array<Record<string, unknown>> };
    assert.equal(cj.x402Version, 2);
    assert.equal(cj.accepts.length, 2);
    assert.equal(cj.accepts[0].network, "eip155:8453");
    assert.equal(cj.accepts[1].network, "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp");
    assert.equal("maxAmountRequired" in cj.accepts[0], false);
    assert.equal("maxAmountRequired" in cj.accepts[1], false);

    // 2. Polar DF_LIVE_ provisions $5 once, debits $0.005 on HTML table extract
    const paid = await fetch(`${srv.base}/v1/extract/tables`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": "DF_LIVE_-TEST-DP" },
      body: JSON.stringify({ html: "<table><tr><th>A</th></tr><tr><td>1</td></tr></table>" }),
    });
    assert.equal(paid.status, 200);
    assert.equal(paid.headers.get("x-docparse-balance-microusdc"), "4995000");
    assert.equal(polarCalls, 1);

    // 3. Invalid request after auth MUST NOT charge
    const errRes = await fetch(`${srv.base}/v1/parse/pdf`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": "DF_LIVE_-TEST-DP" },
      body: JSON.stringify({ base64: Buffer.from("not-a-pdf").toString("base64") }),
    });
    assert.equal(errRes.status, 400);
    const bal = await fetch(`${srv.base}/v1/keys/balance`, { headers: { "X-API-Key": "DF_LIVE_-TEST-DP" } });
    assert.equal(((await bal.json()) as { balanceMicroUsdc: number }).balanceMicroUsdc, 4995000);
  } finally {
    await srv.close();
  }
});

test("Base USDC dp_live_ key claim, anti-double-claim, and TDQS 4.5+ MCP tools/list hygiene", async () => {
  const txHash = "0x" + "cd".repeat(32);
  const payToTopic = "0x" + TEST_ENV.PAY_TO_ADDRESS!.slice(2).toLowerCase().padStart(64, "0");
  const payerTopic = "0x" + "2222222222222222222222222222222222222222".padStart(64, "0");
  const amountHex = "0x" + (200_000).toString(16).padStart(64, "0");

  const mockRpc: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          status: "0x1",
          logs: [
            {
              address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
              topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", payerTopic, payToTopic],
              data: amountHex,
            },
          ],
        },
      }),
      { status: 200 }
    );

  const srv = await startTestServer(TEST_ENV, mockRpc);
  try {
    // 1. Claim dp_live_ key
    const c1 = await fetch(`${srv.base}/v1/keys/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ txHash }),
    });
    assert.equal(c1.status, 200);
    const cd = (await c1.json()) as { apiKey: string; balanceMicroUsdc: number };
    assert.ok(cd.apiKey.startsWith("dp_live_"));
    assert.equal(cd.balanceMicroUsdc, 200_000);

    // 2. Duplicate claim blocked (409)
    const c2 = await fetch(`${srv.base}/v1/keys/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ txHash }),
    });
    assert.equal(c2.status, 409);

    // 3. MCP tools/list follows AGENTS.md Section 6 (verb_noun + full annotations + property descriptions)
    const mcpList = await fetch(`${srv.base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const tools = ((await mcpList.json()) as { result: { tools: Array<Record<string, unknown>> } }).result.tools;
    assert.equal(tools.length, 7);
    for (const t of tools) {
      assert.match(String(t.name), /^(get|claim|parse|extract)_[a-z0-9_]+$/);
      assert.equal(typeof t.title, "string");
      const ann = t.annotations as Record<string, unknown>;
      assert.equal(typeof ann.readOnlyHint, "boolean");
      assert.equal(typeof ann.destructiveHint, "boolean");
      assert.equal(typeof ann.idempotentHint, "boolean");
      assert.equal(typeof ann.openWorldHint, "boolean");
      const props = ((t.inputSchema as Record<string, unknown>).properties ?? {}) as Record<string, Record<string, unknown>>;
      for (const [pn, pd] of Object.entries(props)) {
        assert.equal(typeof pd.description, "string", `Missing description on ${t.name}.${pn}`);
      }
    }

    // 4. MCP get_api_key_balance works free
    const balCall = await fetch(`${srv.base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "get_api_key_balance", arguments: { apiKey: cd.apiKey } },
      }),
    });
    assert.equal(balCall.status, 200);
    assert.match(await balCall.text(), /200000/);
  } finally {
    await srv.close();
  }
});
