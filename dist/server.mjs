// docparse/src/server.ts
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// docparse/src/storage/memory.ts
var MemoryDocParseStore = class {
  keys = /* @__PURE__ */ new Map();
  claims = /* @__PURE__ */ new Map();
  metrics = /* @__PURE__ */ new Map();
  async getApiKey(keyHash) {
    return this.keys.get(keyHash) ?? null;
  }
  async getUsdcClaim(txHash) {
    return this.claims.get(txHash.toLowerCase()) ?? null;
  }
  async creditApiKeyFromClaim(claim, keyPrefix) {
    const normTx = claim.txHash.toLowerCase();
    if (this.claims.has(normTx)) {
      return { credited: false, key: this.keys.get(claim.keyHash) ?? null };
    }
    this.claims.set(normTx, { ...claim, txHash: normTx });
    const existing = this.keys.get(claim.keyHash);
    if (existing) {
      const updated = {
        ...existing,
        balanceMicroUsdc: existing.balanceMicroUsdc + claim.amountMicroUsdc,
        totalDepositedMicroUsdc: existing.totalDepositedMicroUsdc + claim.amountMicroUsdc
      };
      this.keys.set(claim.keyHash, updated);
      return { credited: true, key: updated };
    }
    const created = {
      keyHash: claim.keyHash,
      keyPrefix,
      balanceMicroUsdc: claim.amountMicroUsdc,
      totalDepositedMicroUsdc: claim.amountMicroUsdc,
      totalSpentMicroUsdc: 0,
      callsCount: 0,
      createdAt: claim.claimedAt,
      lastUsedAt: null
    };
    this.keys.set(claim.keyHash, created);
    return { credited: true, key: created };
  }
  async debitApiKey(keyHash, amountMicroUsdc) {
    const existing = this.keys.get(keyHash);
    if (!existing || existing.balanceMicroUsdc < amountMicroUsdc) {
      return { ok: false, balanceMicroUsdc: existing?.balanceMicroUsdc ?? 0 };
    }
    const updated = {
      ...existing,
      balanceMicroUsdc: existing.balanceMicroUsdc - amountMicroUsdc,
      totalSpentMicroUsdc: existing.totalSpentMicroUsdc + amountMicroUsdc,
      callsCount: existing.callsCount + 1,
      lastUsedAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    this.keys.set(keyHash, updated);
    return { ok: true, balanceMicroUsdc: updated.balanceMicroUsdc };
  }
  async recordMetric(route, kind, revenueMicroUsdc = 0) {
    const day = (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
    const id = `${day}::${route}`;
    const entry = this.metrics.get(id) ?? {
      day,
      route,
      paid_calls: 0,
      free_calls: 0,
      challenges_402: 0,
      errors: 0,
      revenue_micro_usdc: 0
    };
    if (kind === "paid") entry.paid_calls += 1;
    else if (kind === "free") entry.free_calls += 1;
    else if (kind === "challenge_402") entry.challenges_402 += 1;
    else entry.errors += 1;
    entry.revenue_micro_usdc += revenueMicroUsdc;
    this.metrics.set(id, entry);
  }
  async getMetricsSummary() {
    return Array.from(this.metrics.values()).sort(
      (a, b) => b.day.localeCompare(a.day) || a.route.localeCompare(b.route)
    );
  }
};

// docparse/src/parsers/documents.ts
import { inflateSync } from "node:zlib";

// docparse/src/parsers/zip.ts
import { inflateRawSync } from "node:zlib";
var MAX_ENTRIES = 200;
var MAX_ENTRY_BYTES = 10 * 1024 * 1024;
var MAX_TOTAL_BYTES = 20 * 1024 * 1024;
function readZipEntries(buf) {
  if (buf.length < 22) {
    throw new Error("Invalid ZIP/Office archive: file too small.");
  }
  let eocdOffset = -1;
  const searchStart = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= searchStart; i -= 1) {
    if (buf.readUInt32LE(i) === 101010256) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error("Invalid ZIP/Office archive: missing EOCD record.");
  }
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (totalEntries > MAX_ENTRIES) {
    throw new Error(`Archive exceeds max allowed entries (${MAX_ENTRIES}).`);
  }
  const files = /* @__PURE__ */ new Map();
  let pos = cdOffset;
  let totalUncompressed = 0;
  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 33639248) {
      throw new Error("Invalid ZIP central directory entry.");
    }
    const method = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/")) continue;
    if (uncompressedSize > MAX_ENTRY_BYTES) {
      throw new Error(`Archive entry '${name}' exceeds max uncompressed size.`);
    }
    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 67324752) {
      throw new Error(`Invalid local file header for '${name}'.`);
    }
    const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) {
      throw new Error(`Truncated ZIP entry '${name}'.`);
    }
    const rawSlice = buf.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) {
      data = Buffer.from(rawSlice);
    } else if (method === 8) {
      data = inflateRawSync(rawSlice, { maxOutputLength: MAX_ENTRY_BYTES });
    } else {
      continue;
    }
    totalUncompressed += data.length;
    if (totalUncompressed > MAX_TOTAL_BYTES) {
      throw new Error("Archive exceeds max total decompressed size (20 MB).");
    }
    files.set(name, data);
  }
  return files;
}

// docparse/src/parsers/documents.ts
var MAX_FILE_BYTES = 5 * 1024 * 1024;
var FETCH_TIMEOUT_MS = 1e4;
function isPrivateOrBlockedHost(hostname) {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local")) return true;
  if (h === "::1" || h.startsWith("fe80:") || h.startsWith("fc") || h.startsWith("fd")) return true;
  const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}
async function loadDocumentBuffer(input, fetchFn = fetch, maxBytes = MAX_FILE_BYTES) {
  if (typeof input.base64 === "string" && input.base64.trim()) {
    const cleaned = input.base64.trim().replace(/^data:[^;]+;base64,/, "");
    const buf = Buffer.from(cleaned, "base64");
    if (buf.length === 0) throw new Error("Field 'base64' decoded to an empty buffer.");
    if (buf.length > maxBytes) {
      throw new Error(`Document exceeds max size (${Math.round(maxBytes / 1024)} KB).`);
    }
    return buf;
  }
  if (typeof input.url === "string" && input.url.trim()) {
    let parsed;
    try {
      parsed = new URL(input.url.trim());
    } catch {
      throw new Error("Invalid document URL.");
    }
    if (parsed.protocol !== "https:") {
      throw new Error("Only https:// document URLs are allowed.");
    }
    if (isPrivateOrBlockedHost(parsed.hostname)) {
      throw new Error("Blocked private/internal host (SSRF protection).");
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetchFn(parsed.toString(), {
        redirect: "manual",
        headers: { "User-Agent": "DocParse-Agent/0.1 (+https://digitalfuture.app)" },
        signal: controller.signal
      });
      if (res.status >= 300 && res.status < 400) {
        throw new Error(`Redirects are disallowed for SSRF safety (HTTP ${res.status}).`);
      }
      if (!res.ok) {
        throw new Error(`Failed to fetch document: HTTP ${res.status}.`);
      }
      const cl = Number(res.headers.get("content-length") || "0");
      if (cl > maxBytes) {
        throw new Error(`Remote document exceeds max size (${Math.round(maxBytes / 1024)} KB).`);
      }
      const arr = await res.arrayBuffer();
      if (arr.byteLength === 0) throw new Error("Remote document is empty.");
      if (arr.byteLength > maxBytes) {
        throw new Error(`Remote document exceeds max size (${Math.round(maxBytes / 1024)} KB).`);
      }
      return Buffer.from(arr);
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error("Provide either 'base64' file data or a public 'https://' 'url'.");
}
function decodeXmlEntities(str) {
  return str.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10))).replace(/&amp;/g, "&");
}
function csvEscape(cell) {
  if (/[",\r\n]/.test(cell)) return `"${cell.replace(/"/g, '""')}"`;
  return cell;
}
function mdCell(cell) {
  return cell.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}
function buildTableObject(rawRows, index, name) {
  const cleanRows = rawRows.filter((r) => r.some((c) => c.trim().length > 0));
  const width = cleanRows.reduce((m, r) => Math.max(m, r.length), 0);
  const padded = cleanRows.map((r) => {
    const out = r.map((c) => c.trim());
    while (out.length < width) out.push("");
    return out;
  });
  const headers = padded[0] ?? [];
  const uniqueHeaders = headers.map((h, i) => h || `col_${i + 1}`);
  const dataRows = padded.slice(1);
  const records = dataRows.map((r) => {
    const rec = {};
    for (let i = 0; i < uniqueHeaders.length; i += 1) {
      rec[uniqueHeaders[i]] = r[i] ?? "";
    }
    return rec;
  });
  const mdLines = [];
  if (uniqueHeaders.length > 0) {
    mdLines.push(`| ${uniqueHeaders.map(mdCell).join(" | ")} |`);
    mdLines.push(`| ${uniqueHeaders.map(() => "---").join(" | ")} |`);
    for (const r of dataRows) {
      mdLines.push(`| ${r.map(mdCell).join(" | ")} |`);
    }
  }
  const csvLines = padded.map((r) => r.map(csvEscape).join(","));
  return {
    index,
    ...name ? { name } : {},
    headers: uniqueHeaders,
    rows: dataRows,
    records,
    markdown: mdLines.join("\n"),
    csv: csvLines.join("\n")
  };
}
function countWords(text) {
  const toks = text.trim().split(/\s+/).filter(Boolean);
  return toks.length;
}
function extractDocxParagraphText(pXml) {
  const parts = [];
  const tokenRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\s*\/>|<w:br\s*\/>/g;
  let m;
  while ((m = tokenRe.exec(pXml)) !== null) {
    if (m[0].startsWith("<w:tab")) parts.push("	");
    else if (m[0].startsWith("<w:br")) parts.push("\n");
    else parts.push(decodeXmlEntities(m[1]));
  }
  return parts.join("").trim();
}
function parseDocxBuffer(buf) {
  const files = readZipEntries(buf);
  const docXmlBuf = files.get("word/document.xml");
  if (!docXmlBuf) {
    throw new Error("Invalid DOCX file: missing word/document.xml.");
  }
  const xml = docXmlBuf.toString("utf8");
  const bodyMatch = xml.match(/<w:body[^>]*>([\s\S]*?)<\/w:body>/);
  const bodyXml = bodyMatch ? bodyMatch[1] : xml;
  const tables = [];
  const mdBlocks = [];
  let headingCount = 0;
  let paragraphCount = 0;
  const warnings = [];
  const blockRe = /<w:tbl(?:\s[^>]*)?>[\s\S]*?<\/w:tbl>|<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g;
  let match;
  while ((match = blockRe.exec(bodyXml)) !== null) {
    const block = match[0];
    if (block.startsWith("<w:tbl")) {
      const trMatches = block.match(/<w:tr(?:\s[^>]*)?>[\s\S]*?<\/w:tr>/g) ?? [];
      const rows = [];
      for (const tr of trMatches) {
        const tcMatches = tr.match(/<w:tc(?:\s[^>]*)?>[\s\S]*?<\/w:tc>/g) ?? [];
        const row = tcMatches.map((tc) => {
          const ps = tc.match(/<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g) ?? [];
          return ps.map(extractDocxParagraphText).filter(Boolean).join(" ");
        });
        if (row.length > 0) rows.push(row);
      }
      if (rows.length > 0) {
        const tbl = buildTableObject(rows, tables.length);
        tables.push(tbl);
        if (tbl.markdown) mdBlocks.push(tbl.markdown);
      }
    } else {
      const text = extractDocxParagraphText(block);
      if (!text) continue;
      paragraphCount += 1;
      const styleMatch = block.match(/<w:pStyle\s+w:val="([^"]+)"/);
      const style = styleMatch ? styleMatch[1] : "";
      const hMatch = style.match(/^Heading(\d)$/i);
      if (hMatch) {
        const lvl = Math.min(6, Math.max(1, Number(hMatch[1])));
        headingCount += 1;
        mdBlocks.push(`${"#".repeat(lvl)} ${text}`);
      } else if (/^Title$/i.test(style)) {
        headingCount += 1;
        mdBlocks.push(`# ${text}`);
      } else if (/<w:numPr[\s>]/.test(block)) {
        mdBlocks.push(`- ${text}`);
      } else {
        mdBlocks.push(text);
      }
    }
  }
  const markdown = mdBlocks.join("\n\n").trim();
  if (!markdown) warnings.push("DOCX contained no extractable text.");
  return {
    format: "docx",
    headingCount,
    paragraphCount,
    wordCount: countWords(markdown),
    charCount: markdown.length,
    markdown,
    tables,
    warnings
  };
}
function colLettersToIndex(letters) {
  let idx = 0;
  for (const ch of letters.toUpperCase()) {
    idx = idx * 26 + (ch.charCodeAt(0) - 64);
  }
  return idx - 1;
}
function parseSharedStrings(xml) {
  const out = [];
  const siRe = /<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = siRe.exec(xml)) !== null) {
    const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
    const chunks = [];
    let tm;
    while ((tm = tRe.exec(m[1])) !== null) {
      chunks.push(decodeXmlEntities(tm[1]));
    }
    out.push(chunks.join(""));
  }
  return out;
}
function parseCellValue(cellXml, type, shared) {
  if (type === "inlineStr") {
    const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
    const chunks = [];
    let tm;
    while ((tm = tRe.exec(cellXml)) !== null) chunks.push(decodeXmlEntities(tm[1]));
    return chunks.join("");
  }
  const vMatch = cellXml.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/);
  if (!vMatch) return null;
  const raw = decodeXmlEntities(vMatch[1]);
  if (type === "s") {
    const idx = Number(raw);
    return Number.isInteger(idx) && idx >= 0 && idx < shared.length ? shared[idx] : raw;
  }
  if (type === "b") return raw === "1";
  if (type === "str" || type === "e") return raw;
  const num = Number(raw);
  return raw !== "" && Number.isFinite(num) ? num : raw;
}
function parseXlsxBuffer(buf, maxRowsPerSheet = 500) {
  const files = readZipEntries(buf);
  const wbBuf = files.get("xl/workbook.xml");
  if (!wbBuf) {
    throw new Error("Invalid XLSX file: missing xl/workbook.xml.");
  }
  const wbXml = wbBuf.toString("utf8");
  const sharedBuf = files.get("xl/sharedStrings.xml");
  const shared = sharedBuf ? parseSharedStrings(sharedBuf.toString("utf8")) : [];
  const relsBuf = files.get("xl/_rels/workbook.xml.rels");
  const relMap = /* @__PURE__ */ new Map();
  if (relsBuf) {
    const rRe = /<Relationship\b([^>]+)\/?>/g;
    let rm;
    while ((rm = rRe.exec(relsBuf.toString("utf8"))) !== null) {
      const id = (rm[1].match(/Id="([^"]+)"/) || [])[1];
      const target = (rm[1].match(/Target="([^"]+)"/) || [])[1];
      if (id && target) {
        const clean = target.replace(/^\/+/, "");
        relMap.set(id, clean.startsWith("xl/") ? clean : `xl/${clean}`);
      }
    }
  }
  const sheetDefs = [];
  const sRe = /<sheet\b([^>]+)\/?>/g;
  let sm;
  let fallbackIdx = 1;
  while ((sm = sRe.exec(wbXml)) !== null) {
    const name = decodeXmlEntities((sm[1].match(/name="([^"]+)"/) || [])[1] || `Sheet${fallbackIdx}`);
    const rid = (sm[1].match(/r:id="([^"]+)"/) || [])[1];
    const resolved = rid && relMap.get(rid) || `xl/worksheets/sheet${fallbackIdx}.xml`;
    sheetDefs.push({ name, path: resolved });
    fallbackIdx += 1;
  }
  const sheets = [];
  const warnings = [];
  let totalRows = 0;
  for (const def of sheetDefs) {
    const sBuf = files.get(def.path);
    if (!sBuf) continue;
    const sXml = sBuf.toString("utf8");
    const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
    const rawTypedRows = [];
    let maxCol = 0;
    let rm;
    while ((rm = rowRe.exec(sXml)) !== null) {
      if (rawTypedRows.length >= maxRowsPerSheet) {
        warnings.push(`Sheet '${def.name}' truncated at ${maxRowsPerSheet} rows.`);
        break;
      }
      const cRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
      const rowArr = [];
      let cm;
      let nextCol = 0;
      while ((cm = cRe.exec(rm[1])) !== null) {
        const attrs = cm[1] || "";
        const body = cm[2] || "";
        const ref = (attrs.match(/r="([A-Za-z]+)\d+"/) || [])[1];
        const colIdx = ref ? colLettersToIndex(ref) : nextCol;
        const type = (attrs.match(/t="([^"]+)"/) || [])[1] || "n";
        while (rowArr.length < colIdx) rowArr.push(null);
        rowArr[colIdx] = parseCellValue(body, type, shared);
        nextCol = colIdx + 1;
        if (nextCol > maxCol) maxCol = nextCol;
      }
      rawTypedRows.push(rowArr);
    }
    const strRows = rawTypedRows.map((r) => {
      const padded = r.map((v) => v === null || v === void 0 ? "" : String(v));
      while (padded.length < maxCol) padded.push("");
      return padded;
    });
    const tbl = buildTableObject(strRows, sheets.length, def.name);
    const typedRecords = [];
    for (let ri = 1; ri < rawTypedRows.length; ri += 1) {
      const rec = {};
      for (let ci = 0; ci < tbl.headers.length; ci += 1) {
        rec[tbl.headers[ci]] = rawTypedRows[ri][ci] ?? null;
      }
      typedRecords.push(rec);
    }
    totalRows += tbl.rows.length;
    sheets.push({
      name: def.name,
      rowCount: tbl.rows.length,
      columnCount: tbl.headers.length,
      headers: tbl.headers,
      rows: tbl.rows,
      records: typedRecords,
      markdown: tbl.markdown,
      csv: tbl.csv
    });
  }
  return {
    format: "xlsx",
    sheetCount: sheets.length,
    totalRows,
    sheets,
    warnings
  };
}
function decodePdfLiteralString(raw) {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    if (next === void 0) break;
    i += 1;
    if (next === "n") out += "\n";
    else if (next === "r") out += "\r";
    else if (next === "t") out += "	";
    else if (next === "b") out += "\b";
    else if (next === "f") out += "\f";
    else if (next === "(" || next === ")" || next === "\\") out += next;
    else if (next === "\r" || next === "\n") {
      if (next === "\r" && raw[i + 1] === "\n") i += 1;
    } else if (/[0-7]/.test(next)) {
      let oct = next;
      if (/[0-7]/.test(raw[i + 1] || "")) {
        oct += raw[i + 1];
        i += 1;
        if (/[0-7]/.test(raw[i + 1] || "")) {
          oct += raw[i + 1];
          i += 1;
        }
      }
      out += String.fromCharCode(parseInt(oct, 8));
    } else {
      out += next;
    }
  }
  return out;
}
function decodePdfHexString(hex) {
  const clean = hex.replace(/\s+/g, "");
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const bytes = Buffer.from(padded, "hex");
  if (bytes.length >= 2 && bytes[0] === 254 && bytes[1] === 255) {
    let s = "";
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      s += String.fromCharCode(bytes[i] << 8 | bytes[i + 1]);
    }
    return s;
  }
  return bytes.toString("latin1");
}
function extractTextFromContentStream(streamText) {
  const lines = [];
  const btRe = /BT\b([\s\S]*?)ET\b/g;
  let bm;
  while ((bm = btRe.exec(streamText)) !== null) {
    const block = bm[1];
    let currentLine = "";
    let i = 0;
    while (i < block.length) {
      const ch = block[i];
      if (ch === "(") {
        let depth = 1;
        let s = "";
        i += 1;
        while (i < block.length && depth > 0) {
          if (block[i] === "\\" && i + 1 < block.length) {
            s += block[i] + block[i + 1];
            i += 2;
            continue;
          }
          if (block[i] === "(") depth += 1;
          else if (block[i] === ")") {
            depth -= 1;
            if (depth === 0) {
              i += 1;
              break;
            }
          }
          s += block[i];
          i += 1;
        }
        currentLine += decodePdfLiteralString(s);
        continue;
      }
      if (ch === "<" && block[i + 1] !== "<") {
        const end = block.indexOf(">", i + 1);
        if (end !== -1) {
          currentLine += decodePdfHexString(block.slice(i + 1, end));
          i = end + 1;
          continue;
        }
      }
      if (ch === "T" && (block[i + 1] === "*" || block[i + 1] === "d" || block[i + 1] === "D")) {
        if (currentLine.trim()) lines.push(currentLine.trimEnd());
        currentLine = "";
        i += 2;
        continue;
      }
      if (ch === "T" && block[i + 1] === "J") {
        if (currentLine.trim()) lines.push(currentLine.trimEnd());
        currentLine = "";
        i += 2;
        continue;
      }
      if (ch === "T" && block[i + 1] === "j") {
        i += 2;
        continue;
      }
      if (ch === "-" && /\d/.test(block[i + 1] || "")) {
        const nm = block.slice(i).match(/^-(\d+(?:\.\d+)?)/);
        if (nm && Number(nm[1]) >= 180) {
          currentLine += Number(nm[1]) >= 600 ? "  " : " ";
        }
        i += nm ? nm[0].length : 1;
        continue;
      }
      i += 1;
    }
    if (currentLine.trim()) lines.push(currentLine.trimEnd());
  }
  return lines;
}
function detectHeuristicTables(text) {
  const lines = text.split(/\r?\n/);
  const tables = [];
  let bucket = [];
  const flush = () => {
    if (bucket.length >= 2) {
      const colCount = bucket[0].length;
      const consistent = bucket.filter((r) => r.length === colCount).length;
      if (colCount >= 2 && consistent >= 2) {
        tables.push(buildTableObject(bucket, tables.length));
      }
    }
    bucket = [];
  };
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      flush();
      continue;
    }
    const parts = line.includes("	") ? line.split("	").map((s) => s.trim()) : line.split(/\s{2,}|\s+\|\s+/).map((s) => s.trim());
    if (parts.length >= 2) {
      bucket.push(parts);
    } else {
      flush();
    }
  }
  flush();
  return tables;
}
function parsePdfBuffer(buf, maxPages = 50) {
  const latin = buf.toString("latin1");
  if (!latin.startsWith("%PDF-")) {
    throw new Error("Invalid PDF file: missing %PDF- header.");
  }
  const titleMatch = latin.match(/\/Title\s*\(([^)]{1,200})\)/);
  const authorMatch = latin.match(/\/Author\s*\(([^)]{1,200})\)/);
  const title = titleMatch ? decodePdfLiteralString(titleMatch[1]).trim() || null : null;
  const author = authorMatch ? decodePdfLiteralString(authorMatch[1]).trim() || null : null;
  const pages = [];
  const warnings = [];
  const streamToken = Buffer.from("stream", "latin1");
  const endStreamToken = Buffer.from("endstream", "latin1");
  let cursor = 0;
  let streamIdx = 0;
  while (cursor < buf.length && streamIdx < 500) {
    const sPos = buf.indexOf(streamToken, cursor);
    if (sPos === -1) break;
    if (sPos >= 3 && buf.subarray(sPos - 3, sPos).toString("latin1") === "end") {
      cursor = sPos + 6;
      continue;
    }
    const dictSlice = latin.slice(Math.max(0, sPos - 400), sPos);
    let dataStart = sPos + 6;
    if (buf[dataStart] === 13 && buf[dataStart + 1] === 10) dataStart += 2;
    else if (buf[dataStart] === 10 || buf[dataStart] === 13) dataStart += 1;
    const ePos = buf.indexOf(endStreamToken, dataStart);
    if (ePos === -1) break;
    let dataEnd = ePos;
    if (buf[dataEnd - 2] === 13 && buf[dataEnd - 1] === 10) dataEnd -= 2;
    else if (buf[dataEnd - 1] === 10 || buf[dataEnd - 1] === 13) dataEnd -= 1;
    cursor = ePos + 9;
    streamIdx += 1;
    const rawBytes = buf.subarray(dataStart, dataEnd);
    let decoded = "";
    if (/\/FlateDecode\b/.test(dictSlice)) {
      try {
        decoded = inflateSync(rawBytes, { maxOutputLength: 5 * 1024 * 1024 }).toString("latin1");
      } catch {
        continue;
      }
    } else if (/\/Image\b|\/DCTDecode\b|\/JPXDecode\b/.test(dictSlice)) {
      continue;
    } else {
      decoded = rawBytes.toString("latin1");
    }
    if (!decoded.includes("BT")) continue;
    const lines = extractTextFromContentStream(decoded);
    const pageText = lines.join("\n").trim();
    if (!pageText) continue;
    if (pages.length >= maxPages) {
      warnings.push(`PDF truncated at ${maxPages} extracted pages.`);
      break;
    }
    pages.push({ page: pages.length + 1, text: pageText });
  }
  if (pages.length === 0) {
    warnings.push("No text streams extracted (document may be a scanned image-only PDF requiring OCR).");
  }
  const markdown = pages.map((p) => pages.length > 1 ? `## Page ${p.page}

${p.text}` : p.text).join("\n\n").trim();
  const tables = detectHeuristicTables(pages.map((p) => p.text).join("\n\n"));
  return {
    format: "pdf",
    title,
    author,
    pageCount: pages.length,
    wordCount: countWords(markdown),
    charCount: markdown.length,
    markdown,
    pages,
    tables,
    warnings
  };
}
function stripHtmlTags(html) {
  return decodeXmlEntities(
    html.replace(/<script[\s\S]*?<\/script>/gi, "").replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim()
  );
}
function extractHtmlTables(html) {
  const tables = [];
  const tRe = /<table\b[^>]*>([\s\S]*?)<\/table>/gi;
  let tm;
  while ((tm = tRe.exec(html)) !== null) {
    const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
    const rows = [];
    let rm;
    while ((rm = trRe.exec(tm[1])) !== null) {
      const cRe = /<(?:th|td)\b[^>]*>([\s\S]*?)<\/(?:th|td)>/gi;
      const row = [];
      let cm;
      while ((cm = cRe.exec(rm[1])) !== null) {
        row.push(stripHtmlTags(cm[1]));
      }
      if (row.length > 0) rows.push(row);
    }
    if (rows.length > 0) {
      tables.push(buildTableObject(rows, tables.length));
    }
  }
  return tables;
}
async function extractDocumentTables(input, fetchFn = fetch) {
  if (typeof input.html === "string" && input.html.trim()) {
    const tables = extractHtmlTables(input.html);
    return {
      detectedFormat: "html",
      tableCount: tables.length,
      tables,
      warnings: tables.length === 0 ? ["No <table> elements found in HTML input."] : []
    };
  }
  const buf = await loadDocumentBuffer(input, fetchFn);
  if (buf.subarray(0, 5).toString("latin1") === "%PDF-") {
    const pdf = parsePdfBuffer(buf, input.maxPages ?? 50);
    return { detectedFormat: "pdf", tableCount: pdf.tables.length, tables: pdf.tables, warnings: pdf.warnings };
  }
  if (buf.length >= 4 && buf[0] === 80 && buf[1] === 75 && buf[2] === 3 && buf[3] === 4) {
    const files = readZipEntries(buf);
    if (files.has("word/document.xml")) {
      const docx = parseDocxBuffer(buf);
      return { detectedFormat: "docx", tableCount: docx.tables.length, tables: docx.tables, warnings: docx.warnings };
    }
    if (files.has("xl/workbook.xml")) {
      const xlsx = parseXlsxBuffer(buf, input.maxRowsPerSheet ?? 500);
      const tables = xlsx.sheets.map(
        (s, idx) => buildTableObject([s.headers, ...s.rows], idx, s.name)
      );
      return { detectedFormat: "xlsx", tableCount: tables.length, tables, warnings: xlsx.warnings };
    }
    throw new Error("ZIP archive is neither a valid DOCX nor XLSX document.");
  }
  const asText = buf.toString("utf8");
  if (/<table\b/i.test(asText)) {
    const tables = extractHtmlTables(asText);
    return { detectedFormat: "html", tableCount: tables.length, tables, warnings: [] };
  }
  throw new Error("Unsupported document format. Provide PDF, DOCX, XLSX, or HTML.");
}

// docparse/src/keys/usdc-keys.ts
import { createHash, randomBytes } from "node:crypto";

// docparse/src/keys/polar-keys.ts
var POLAR_ORG_ID = "7b94deb2-f8f5-4248-a1f7-4692422053f1";
var POLAR_CHECKOUT_URL = "https://buy.polar.sh/polar_cl_FJa66QZyMpP1QpVxGxYcrYiz4Qd4GBmGywNSV1uySi6";
var POLAR_VALIDATE_URL = "https://api.polar.sh/v1/customer-portal/license-keys/validate";
var POLAR_BENEFIT_CREDITS = {
  "264ca6aa-96c5-4e1b-8a08-b2554665327d": 5e6,
  // $5 Starter
  "a9f6e073-4646-45cd-a264-b42a70c6fadd": 1e7,
  // $10 Builder
  "e37a7037-d592-46d7-84c3-110ea7c2eb12": 2e7
  // $20 Pro
};
function isPolarApiKey(key) {
  return /^DF_LIVE_/i.test(key.trim());
}
function buildPolarCardCheckoutInfo() {
  return {
    provider: "Polar.sh (Visa / Mastercard / Apple Pay)",
    checkoutUrl: POLAR_CHECKOUT_URL,
    packsUsd: [5, 10, 20],
    sharedAcrossAllServices: true,
    header: "X-API-Key: DF_LIVE_-...",
    description: "Pay by card ($5/$10/$20) and receive an instant DF_LIVE_ API key valid across all DigitalFuture REST & Remote MCP services."
  };
}
async function resolvePolarApiKey(apiKey, store, fetchFn = fetch) {
  const normalizedKey = apiKey.trim();
  const keyHash = await sha256Hex(normalizedKey);
  const existing = await store.getApiKey(keyHash);
  if (existing) {
    return { ok: true, keyHash, record: existing, provisioned: false };
  }
  let res;
  try {
    res = await fetchFn(POLAR_VALIDATE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: normalizedKey, organization_id: POLAR_ORG_ID })
    });
  } catch {
    return { ok: false, reason: "polar_validate_error" };
  }
  if (!res.ok) {
    return { ok: false, reason: res.status === 404 ? "api_key_invalid" : "polar_validate_error" };
  }
  let data;
  try {
    data = await res.json();
  } catch {
    return { ok: false, reason: "polar_validate_error" };
  }
  if (String(data.status || "") !== "granted") {
    return { ok: false, reason: "api_key_revoked" };
  }
  if (data.expires_at) {
    const expMs = Date.parse(String(data.expires_at));
    if (Number.isFinite(expMs) && expMs <= Date.now()) {
      return { ok: false, reason: "api_key_expired" };
    }
  }
  const credits = POLAR_BENEFIT_CREDITS[String(data.benefit_id || "")];
  if (!credits) {
    return { ok: false, reason: "api_key_invalid_tier" };
  }
  const claimTx = `polar:${String(data.id || keyHash)}`.toLowerCase();
  const payer = `polar:${String(data.customer_id || "customer")}`;
  const keyPrefix = String(data.display_key || `${normalizedKey.slice(0, 14)}...`);
  await store.creditApiKeyFromClaim(
    {
      txHash: claimTx,
      keyHash,
      payerAddress: payer,
      amountMicroUsdc: credits,
      claimedAt: (/* @__PURE__ */ new Date()).toISOString()
    },
    keyPrefix
  );
  const record = await store.getApiKey(keyHash);
  if (!record) {
    return { ok: false, reason: "api_key_provision_failed" };
  }
  return { ok: true, keyHash, record, provisioned: true };
}

// docparse/src/keys/usdc-keys.ts
var BASE_USDC_CONTRACT = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
var TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
var DEFAULT_BASE_RPC = "https://mainnet.base.org";
var MIN_CLAIM_MICRO_USDC = 1e5;
var KEY_PREFIX_TOKEN = "dp_live_";
async function sha256Hex(input) {
  return createHash("sha256").update(input, "utf8").digest("hex");
}
function generateApiKey() {
  return `${KEY_PREFIX_TOKEN}${randomBytes(18).toString("hex")}`;
}
function extractApiKey(headers, rpcMeta) {
  const getHeader = (name) => {
    const val = headers[name.toLowerCase()];
    if (Array.isArray(val)) return (val[0] || "").trim();
    return (val || "").trim();
  };
  const xApiKey = getHeader("x-api-key");
  if (xApiKey && (xApiKey.startsWith(KEY_PREFIX_TOKEN) || isPolarApiKey(xApiKey))) {
    return xApiKey;
  }
  const auth = getHeader("authorization");
  if (auth && /^bearer\s+/i.test(auth)) {
    const token = auth.replace(/^bearer\s+/i, "").trim();
    if (token.startsWith(KEY_PREFIX_TOKEN) || isPolarApiKey(token)) return token;
  }
  if (rpcMeta && typeof rpcMeta === "object") {
    const metaKey = rpcMeta["x-api-key"] ?? rpcMeta["apiKey"] ?? rpcMeta["docparse/apiKey"];
    if (typeof metaKey === "string" && (metaKey.trim().startsWith(KEY_PREFIX_TOKEN) || isPolarApiKey(metaKey.trim()))) {
      return metaKey.trim();
    }
  }
  return null;
}
function normalizeTopicAddress(topic) {
  const clean = topic.toLowerCase().replace(/^0x/, "");
  return clean.length < 40 ? "" : `0x${clean.slice(-40)}`;
}
async function claimUsdcApiKey(input, env, store, fetchFn = fetch) {
  const txHash = String(input.txHash || "").trim().toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(txHash)) {
    return { ok: false, status: 400, error: "Invalid Base Mainnet txHash (expected 0x + 64 hex chars)." };
  }
  const payTo = (env.PAY_TO_ADDRESS || "").trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(payTo) || payTo === "0x0000000000000000000000000000000000000000") {
    return { ok: false, status: 500, error: "Server PAY_TO_ADDRESS is not configured." };
  }
  if (await store.getUsdcClaim(txHash)) {
    return { ok: false, status: 409, error: "This Base USDC transaction hash has already been claimed." };
  }
  const rpcUrl = env.BASE_RPC_URL || DEFAULT_BASE_RPC;
  let receipt = null;
  try {
    const rpcRes = await fetchFn(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionReceipt", params: [txHash] })
    });
    if (!rpcRes.ok) return { ok: false, status: 502, error: `Base RPC error: HTTP ${rpcRes.status}` };
    const rpcJson = await rpcRes.json();
    if (rpcJson.error) return { ok: false, status: 502, error: `Base RPC error: ${rpcJson.error.message || "unknown"}` };
    receipt = rpcJson.result ?? null;
  } catch (err) {
    return { ok: false, status: 502, error: err instanceof Error ? err.message : "Base RPC unreachable" };
  }
  if (!receipt) return { ok: false, status: 404, error: "Transaction receipt not found on Base Mainnet yet." };
  if (receipt.status !== "0x1") return { ok: false, status: 400, error: "Base transaction failed on-chain (status != 0x1)." };
  const usdcContract = (env.X402_ASSET || BASE_USDC_CONTRACT).trim().toLowerCase();
  let totalMicroUsdc = 0n;
  let payer = "";
  for (const log of receipt.logs || []) {
    if (!log.address || log.address.toLowerCase() !== usdcContract) continue;
    if (!Array.isArray(log.topics) || log.topics.length < 3) continue;
    if (log.topics[0].toLowerCase() !== TRANSFER_TOPIC) continue;
    if (normalizeTopicAddress(log.topics[2]) !== payTo) continue;
    try {
      const val = BigInt(log.data || "0x0");
      if (val > 0n) {
        totalMicroUsdc += val;
        if (!payer) payer = normalizeTopicAddress(log.topics[1]);
      }
    } catch {
    }
  }
  if (totalMicroUsdc === 0n) {
    return { ok: false, status: 400, error: `No Base Mainnet USDC transfer to ${env.PAY_TO_ADDRESS} found.` };
  }
  if (totalMicroUsdc < BigInt(MIN_CLAIM_MICRO_USDC)) {
    return { ok: false, status: 400, error: "Minimum deposit is $0.10 USDC (100000 micro-USDC)." };
  }
  if (totalMicroUsdc > BigInt(Number.MAX_SAFE_INTEGER)) {
    return { ok: false, status: 400, error: "Deposit amount exceeds safe integer range." };
  }
  const amountMicroUsdc = Number(totalMicroUsdc);
  const existingKeyInput = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  let rawKey;
  let keyHash;
  let keyPrefix;
  let toppedUpExistingKey = false;
  if (existingKeyInput) {
    if (!existingKeyInput.startsWith(KEY_PREFIX_TOKEN)) {
      return { ok: false, status: 400, error: `Existing apiKey must start with '${KEY_PREFIX_TOKEN}'.` };
    }
    keyHash = await sha256Hex(existingKeyInput);
    const existingRecord = await store.getApiKey(keyHash);
    if (!existingRecord) return { ok: false, status: 404, error: "Provided apiKey was not found." };
    rawKey = existingKeyInput;
    keyPrefix = existingRecord.keyPrefix;
    toppedUpExistingKey = true;
  } else {
    rawKey = generateApiKey();
    keyHash = await sha256Hex(rawKey);
    keyPrefix = `${rawKey.slice(0, 14)}...`;
  }
  const { credited, key } = await store.creditApiKeyFromClaim(
    { txHash, keyHash, payerAddress: payer || "unknown", amountMicroUsdc, claimedAt: (/* @__PURE__ */ new Date()).toISOString() },
    keyPrefix
  );
  if (!credited || !key) {
    return { ok: false, status: 409, error: "This Base USDC transaction hash has already been claimed." };
  }
  return {
    ok: true,
    status: 200,
    apiKey: toppedUpExistingKey ? void 0 : rawKey,
    toppedUpExistingKey,
    keyPrefix: key.keyPrefix,
    txHash,
    payer,
    creditedMicroUsdc: amountMicroUsdc,
    creditedUsd: Number((amountMicroUsdc / 1e6).toFixed(6)),
    balanceMicroUsdc: key.balanceMicroUsdc,
    balanceUsd: Number((key.balanceMicroUsdc / 1e6).toFixed(6)),
    usage: {
      header: `X-API-Key: <your_${KEY_PREFIX_TOKEN}key> (or Authorization: Bearer <your_${KEY_PREFIX_TOKEN}key>)`,
      balanceEndpoint: "GET /v1/keys/balance"
    }
  };
}
async function lookupApiKeyBalance(apiKey, store) {
  return store.getApiKey(await sha256Hex(apiKey));
}

// docparse/src/x402/middleware.ts
var DEFAULT_PAY_TO_BASE = "0x09E9519dC2b8492E5A272945e15d70199B8aF6B4";
var DEFAULT_NETWORK_BASE = "eip155:8453";
var DEFAULT_ASSET_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
var DEFAULT_FACILITATOR = "https://facilitator.payai.network";
var DEFAULT_SOLANA_NETWORK = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
var DEFAULT_SOLANA_ASSET = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
var DEFAULT_SOLANA_PAY_TO = "5Krb4iAfhSUapx3Bq6P21WDRLGgCkpGPfHMexaM1kqKy";
var DEFAULT_SOLANA_FEE_PAYER = "CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww";
var DEFAULT_AGENTSTATS_INGEST_URL = "https://agentstats.pulauberapi.workers.dev/api/ingest/paid";
function reportSettledPaidEvent(serviceId, route, txHash, network, fetchFn) {
  if (!txHash || fetchFn !== fetch) return;
  const url = (process.env.AGENTSTATS_INGEST_URL || DEFAULT_AGENTSTATS_INGEST_URL).trim();
  if (!url || url.toLowerCase() === "off") return;
  void fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ service: serviceId, route, txHash, network }),
    signal: AbortSignal.timeout(4e3)
  }).catch(() => {
  });
}
function encodeBase64Json(obj) {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64");
}
function decodeBase64Json(raw) {
  try {
    const trimmed = raw.trim();
    if (trimmed.startsWith("{")) return JSON.parse(trimmed);
    return JSON.parse(Buffer.from(trimmed, "base64").toString("utf8"));
  } catch {
    return null;
  }
}
function sanitizeVerifyReason(reason) {
  return String(reason || "unknown").toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 32) || "unknown";
}
function mapNetworkForVersion(network, version) {
  if (version === 1) {
    if (network === "eip155:8453") return "base";
    if (network === "eip155:84532") return "base-sepolia";
    if (network === DEFAULT_SOLANA_NETWORK) return "solana";
  } else {
    if (network === "base") return "eip155:8453";
    if (network === "base-sepolia") return "eip155:84532";
    if (network === "solana") return DEFAULT_SOLANA_NETWORK;
  }
  return network;
}
function normalizeObjectSchema(raw) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const clone = { ...src };
  delete clone.$schema;
  delete clone.$id;
  if (!clone.type) clone.type = "object";
  if (clone.type === "object" && (!clone.properties || typeof clone.properties !== "object")) {
    clone.properties = {};
  }
  return clone;
}
function synthesizeValueFromSchema(schema, keyName = "", depth = 0) {
  if (depth > 5 || !schema || typeof schema !== "object" || Array.isArray(schema)) {
    return "example";
  }
  const s = schema;
  if ("example" in s && s.example !== void 0) return s.example;
  if (Array.isArray(s.examples) && s.examples.length > 0) return s.examples[0];
  if ("default" in s && s.default !== void 0) return s.default;
  if ("const" in s && s.const !== void 0) return s.const;
  if (Array.isArray(s.enum) && s.enum.length > 0) return s.enum[0];
  if (Array.isArray(s.oneOf) && s.oneOf.length > 0) {
    return synthesizeValueFromSchema(s.oneOf[0], keyName, depth + 1);
  }
  if (Array.isArray(s.anyOf) && s.anyOf.length > 0) {
    return synthesizeValueFromSchema(s.anyOf[0], keyName, depth + 1);
  }
  let t = s.type;
  if (Array.isArray(t)) {
    t = t.find((x) => x !== "null") ?? t[0];
  }
  if (!t) {
    if (s.properties && typeof s.properties === "object") t = "object";
    else if (s.items) t = "array";
    else t = "string";
  }
  if (t === "null") return null;
  if (t === "boolean") return true;
  if (t === "integer" || t === "number") {
    let val = 1;
    if (typeof s.minimum === "number") val = Math.max(val, s.minimum);
    if (typeof s.exclusiveMinimum === "number") val = Math.max(val, s.exclusiveMinimum + 1);
    if (typeof s.maximum === "number") val = Math.min(val, s.maximum);
    if (t === "integer") val = Math.round(val);
    return val;
  }
  if (t === "array") {
    const minItems = typeof s.minItems === "number" && s.minItems > 0 ? Math.min(s.minItems, 3) : 0;
    if (minItems === 0) return [];
    return Array.from(
      { length: minItems },
      () => synthesizeValueFromSchema(s.items, keyName, depth + 1)
    );
  }
  if (t === "object") {
    const props = s.properties && typeof s.properties === "object" && !Array.isArray(s.properties) ? s.properties : {};
    const required = Array.isArray(s.required) ? s.required.filter((k) => typeof k === "string") : [];
    const keys = required.length > 0 ? required : Object.keys(props).slice(0, 3);
    const obj = {};
    for (const k of keys) {
      obj[k] = synthesizeValueFromSchema(props[k], k, depth + 1);
    }
    return obj;
  }
  const lk = keyName.toLowerCase();
  let str = "example";
  if (s.format === "uri" || s.format === "url" || lk === "url" || lk.endsWith("url") || lk.endsWith("uri")) {
    str = "https://example.com";
  } else if (s.format === "email" || lk.includes("email")) {
    str = "agent@example.com";
  } else if (s.format === "date") {
    str = "2027-01-01";
  } else if (s.format === "date-time") {
    str = "2027-01-01T00:00:00Z";
  }
  if (typeof s.minLength === "number" && str.length < s.minLength) {
    str = str + "x".repeat(s.minLength - str.length);
  }
  if (typeof s.maxLength === "number" && str.length > s.maxLength) {
    str = str.slice(0, Math.max(0, s.maxLength));
  }
  return str;
}
function synthesizeExampleFromSchema(schema) {
  const val = synthesizeValueFromSchema(normalizeObjectSchema(schema), "", 0);
  return val && typeof val === "object" && !Array.isArray(val) ? val : {};
}
function buildBazaarExtension(spec) {
  const inputObjSchema = normalizeObjectSchema(spec.inputSchema);
  const exampleInput = synthesizeExampleFromSchema(inputObjSchema);
  const outputSpec = { type: "json", example: spec.outputExample };
  if (spec.method === "GET") {
    return {
      info: {
        input: { type: "http", method: "GET", queryParams: exampleInput },
        output: outputSpec
      },
      schema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          input: {
            type: "object",
            properties: {
              type: { type: "string", const: "http" },
              method: { type: "string", enum: ["GET", "HEAD", "DELETE"] },
              queryParams: inputObjSchema
            },
            required: ["type", "method"],
            additionalProperties: false
          },
          output: {
            type: "object",
            properties: { type: { type: "string" }, example: { type: "object" } },
            required: ["type"]
          }
        },
        required: ["input"]
      }
    };
  }
  return {
    info: {
      input: { type: "http", method: spec.method, bodyType: "json", body: exampleInput },
      output: outputSpec
    },
    schema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {
        input: {
          type: "object",
          properties: {
            type: { type: "string", const: "http" },
            method: { type: "string", enum: ["POST", "PUT", "PATCH"] },
            bodyType: { type: "string", enum: ["json", "form-data", "text"] },
            body: inputObjSchema
          },
          required: ["type", "method", "bodyType", "body"],
          additionalProperties: false
        },
        output: {
          type: "object",
          properties: { type: { type: "string" }, example: { type: "object" } },
          required: ["type"]
        }
      },
      required: ["input"]
    }
  };
}
function buildV1OutputSchema(spec) {
  const inputObjSchema = normalizeObjectSchema(spec.inputSchema);
  if (spec.method === "GET") {
    return {
      input: {
        type: "http",
        method: "GET",
        discoverable: true,
        queryParams: inputObjSchema
      },
      output: spec.outputExample
    };
  }
  return {
    input: {
      type: "http",
      method: spec.method,
      discoverable: true,
      bodyType: "json",
      bodyFields: inputObjSchema
    },
    output: spec.outputExample
  };
}
function buildPaymentRequiredPayload(requestUrl, spec, env) {
  const network = env.X402_NETWORK || DEFAULT_NETWORK_BASE;
  const asset = env.X402_ASSET || DEFAULT_ASSET_BASE;
  const payTo = env.PAY_TO_ADDRESS || DEFAULT_PAY_TO_BASE;
  const amount = String(spec.priceMicroUsdc);
  const origin = new URL(requestUrl).origin;
  const solanaPayTo = (env.SOLANA_PAY_TO_ADDRESS ?? DEFAULT_SOLANA_PAY_TO).trim();
  const solanaFeePayer = (env.SOLANA_FEE_PAYER ?? DEFAULT_SOLANA_FEE_PAYER).trim();
  const accepts = [
    {
      scheme: "exact",
      network,
      asset,
      amount,
      payTo,
      maxTimeoutSeconds: 60,
      extra: { name: "USD Coin", version: "2" }
    }
  ];
  if (solanaPayTo && solanaPayTo !== "disabled") {
    accepts.push({
      scheme: "exact",
      network: DEFAULT_SOLANA_NETWORK,
      asset: DEFAULT_SOLANA_ASSET,
      amount,
      payTo: solanaPayTo,
      maxTimeoutSeconds: 60,
      extra: { feePayer: solanaFeePayer }
    });
  }
  return {
    x402Version: 2,
    error: "Payment required to access this DocParse endpoint",
    resource: { url: requestUrl, description: spec.description, mimeType: "application/json" },
    accepts,
    alternativePayment: {
      type: "prepaid_usdc_api_key",
      description: "No x402 wallet? Send >= $0.10 USDC on Base Mainnet to payTo, claim an instant key via POST /v1/keys/claim (or MCP tool claim_usdc_api_key), then pass X-API-Key header.",
      network,
      asset,
      payTo,
      minDepositUsd: 0.1,
      claimEndpoint: `${origin}/v1/keys/claim`,
      balanceEndpoint: `${origin}/v1/keys/balance`,
      mcpTool: "claim_usdc_api_key",
      header: "X-API-Key: dp_live_...",
      cardCheckout: buildPolarCardCheckoutInfo()
    },
    extensions: {
      bazaar: buildBazaarExtension(spec)
    }
  };
}
function make402(payload, errorOverride) {
  const body = errorOverride ? { ...payload, error: errorOverride } : payload;
  return {
    status: 402,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "PAYMENT-REQUIRED": encodeBase64Json(payload)
    },
    body
  };
}
async function enforceX402Payment(requestUrl, headers, spec, env, store, fetchFn = fetch, rpcMeta) {
  if (env.X402_ENABLED === "false") {
    return { allowed: true, paid: false, paymentMethod: "free" };
  }
  const requiredPayload = buildPaymentRequiredPayload(requestUrl, spec, env);
  const apiKey = extractApiKey(headers, rpcMeta);
  if (apiKey && isPolarApiKey(apiKey)) {
    const resolved = await resolvePolarApiKey(apiKey, store, fetchFn);
    if (!resolved.ok || !resolved.record || !resolved.keyHash) {
      return {
        allowed: false,
        paid: false,
        verifyRejected: true,
        verifyReason: resolved.reason || "api_key_invalid",
        challenge: make402(
          requiredPayload,
          `Invalid or inactive DF_LIVE_ API key. Purchase a prepaid card pack ($5/$10/$20) at ${POLAR_CHECKOUT_URL}`
        )
      };
    }
    if (resolved.record.balanceMicroUsdc < spec.priceMicroUsdc) {
      return {
        allowed: false,
        paid: false,
        verifyRejected: true,
        verifyReason: "api_key_insufficient_balance",
        challenge: make402(
          requiredPayload,
          `Insufficient API key balance (${resolved.record.balanceMicroUsdc} micro-USD < ${spec.priceMicroUsdc} required).`
        )
      };
    }
    const keyHash = resolved.keyHash;
    return {
      allowed: true,
      paid: true,
      paymentMethod: "api_key",
      settle: async () => {
        const debited = await store.debitApiKey(keyHash, spec.priceMicroUsdc);
        return {
          ok: debited.ok,
          remainingBalanceMicroUsdc: debited.balanceMicroUsdc,
          error: debited.ok ? void 0 : "Concurrent balance depletion"
        };
      }
    };
  }
  if (apiKey) {
    const keyHash = await sha256Hex(apiKey);
    const keyRecord = await store.getApiKey(keyHash);
    if (!keyRecord) {
      return {
        allowed: false,
        paid: false,
        verifyRejected: true,
        verifyReason: "api_key_invalid",
        challenge: make402(requiredPayload, "Invalid X-API-Key. Claim a prepaid Base USDC key via POST /v1/keys/claim.")
      };
    }
    if (keyRecord.balanceMicroUsdc < spec.priceMicroUsdc) {
      return {
        allowed: false,
        paid: false,
        verifyRejected: true,
        verifyReason: "api_key_low_balance",
        challenge: make402(
          requiredPayload,
          `Insufficient API key balance (${keyRecord.balanceMicroUsdc} micro-USDC < ${spec.priceMicroUsdc} required).`
        )
      };
    }
    return {
      allowed: true,
      paid: true,
      paymentMethod: "api_key",
      settle: async () => {
        const debited = await store.debitApiKey(keyHash, spec.priceMicroUsdc);
        return {
          ok: debited.ok,
          remainingBalanceMicroUsdc: debited.balanceMicroUsdc,
          error: debited.ok ? void 0 : "Concurrent balance depletion"
        };
      }
    };
  }
  const hdr = (name) => {
    const v = headers[name.toLowerCase()];
    return Array.isArray(v) ? (v[0] || "").trim() : (v || "").trim();
  };
  let paymentHeader = hdr("payment-signature") || hdr("x-payment");
  let decodedPayment = null;
  if (!paymentHeader && rpcMeta && "x402/payment" in rpcMeta) {
    const metaPay = rpcMeta["x402/payment"];
    if (typeof metaPay === "string" && metaPay.trim()) {
      paymentHeader = metaPay.trim();
    } else if (metaPay && typeof metaPay === "object") {
      decodedPayment = metaPay;
      paymentHeader = encodeBase64Json(decodedPayment);
    }
  }
  if (!paymentHeader) {
    return { allowed: false, paid: false, challenge: make402(requiredPayload) };
  }
  if (!decodedPayment) decodedPayment = decodeBase64Json(paymentHeader);
  if (!decodedPayment) {
    return {
      allowed: false,
      paid: false,
      verifyRejected: true,
      verifyReason: "malformed_header",
      challenge: make402(requiredPayload, "Malformed PAYMENT-SIGNATURE header")
    };
  }
  const facilitatorBase = (env.X402_FACILITATOR_URL || DEFAULT_FACILITATOR).replace(/\/+$/, "");
  const facHeaders = { "Content-Type": "application/json" };
  if (env.X402_FACILITATOR_AUTH) facHeaders.Authorization = env.X402_FACILITATOR_AUTH;
  const clientVersion = decodedPayment.x402Version === 1 ? 1 : 2;
  const acceptsList = requiredPayload.accepts;
  const acceptedObj = decodedPayment.accepted && typeof decodedPayment.accepted === "object" ? decodedPayment.accepted : void 0;
  const rawClientNet = String(acceptedObj?.network || decodedPayment.network || "");
  const normalizedClientNet = rawClientNet ? mapNetworkForVersion(rawClientNet, 2) : "";
  const baseRequirements = (normalizedClientNet ? acceptsList.find((opt) => String(opt.network) === normalizedClientNet) : void 0) || acceptsList[0];
  const paymentRequirements = clientVersion === 1 ? {
    scheme: baseRequirements.scheme,
    network: mapNetworkForVersion(String(baseRequirements.network || DEFAULT_NETWORK_BASE), 1),
    maxAmountRequired: String(spec.priceMicroUsdc),
    resource: requestUrl,
    description: spec.description,
    mimeType: "application/json",
    payTo: baseRequirements.payTo,
    maxTimeoutSeconds: baseRequirements.maxTimeoutSeconds,
    asset: baseRequirements.asset,
    extra: baseRequirements.extra,
    outputSchema: buildV1OutputSchema(spec)
  } : {
    scheme: baseRequirements.scheme,
    network: mapNetworkForVersion(String(baseRequirements.network || DEFAULT_NETWORK_BASE), 2),
    asset: baseRequirements.asset,
    amount: String(spec.priceMicroUsdc),
    payTo: baseRequirements.payTo,
    maxTimeoutSeconds: baseRequirements.maxTimeoutSeconds,
    extra: baseRequirements.extra
  };
  const facilitatorPaymentPayload = clientVersion === 2 ? {
    ...decodedPayment,
    resource: decodedPayment.resource && typeof decodedPayment.resource === "object" ? decodedPayment.resource : requiredPayload.resource,
    extensions: {
      ...requiredPayload.extensions,
      ...decodedPayment.extensions && typeof decodedPayment.extensions === "object" ? decodedPayment.extensions : {}
    }
  } : decodedPayment;
  const verifyBody = JSON.stringify({
    x402Version: clientVersion,
    paymentPayload: facilitatorPaymentPayload,
    paymentRequirements
  });
  let verifyOk = false;
  let verifyReason = "facilitator_verify_failed";
  try {
    const vRes = await fetchFn(`${facilitatorBase}/verify`, {
      method: "POST",
      headers: facHeaders,
      body: verifyBody
    });
    let vJson = null;
    try {
      vJson = await vRes.json();
    } catch {
      vJson = null;
    }
    if (vRes.ok && vJson) {
      verifyOk = Boolean(vJson.isValid ?? vJson.valid ?? false);
      if (!verifyOk) verifyReason = String(vJson.invalidReason ?? vJson.invalidMessage ?? "invalid_payment");
    } else if (vJson && (typeof vJson.invalidReason === "string" || typeof vJson.error === "string")) {
      verifyReason = String(vJson.invalidReason ?? vJson.error);
    } else {
      verifyReason = `facilitator_http_${vRes.status}`;
    }
  } catch (err) {
    verifyReason = err instanceof Error ? err.message : "facilitator_unreachable";
  }
  if (!verifyOk) {
    return {
      allowed: false,
      paid: false,
      verifyRejected: true,
      verifyReason,
      challenge: make402(requiredPayload, `Payment verification rejected: ${verifyReason}`)
    };
  }
  const settle = async () => {
    try {
      const sRes = await fetchFn(`${facilitatorBase}/settle`, {
        method: "POST",
        headers: facHeaders,
        body: verifyBody
      });
      const sJson = await sRes.json();
      const success = Boolean(sRes.ok && (sJson.success ?? sJson.settled ?? false));
      const txHash = typeof sJson.transaction === "string" ? sJson.transaction : typeof sJson.txHash === "string" ? sJson.txHash : void 0;
      if (success && txHash) {
        reportSettledPaidEvent("docparse", spec.path, txHash, String(paymentRequirements.network || ""), fetchFn);
      }
      return {
        ok: success,
        txHash,
        paymentResponseHeader: encodeBase64Json({
          success,
          transaction: txHash ?? null,
          network: paymentRequirements.network
        }),
        error: success ? void 0 : String(sJson.errorReason ?? sJson.error ?? "Settlement failed")
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "Settlement error" };
    }
  };
  return { allowed: true, paid: true, paymentMethod: "x402", settle };
}

// docparse/src/mcp/handler.ts
var MCP_TOOLS = [
  {
    name: "get_docparse_info",
    title: "Get DocParse Info & Pricing",
    description: "Free read-only discovery tool returning DocParse capabilities, supported document formats (PDF, DOCX, XLSX, HTML), dual-rail x402 USDC pricing, and Polar.sh card checkout URL. Returns JSON object; never fails on valid empty input.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: {
      title: "Get DocParse Info & Pricing",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "claim_usdc_api_key",
    title: "Claim Prepaid Base USDC API Key",
    description: "Free tool to verify a Base Mainnet USDC transfer (>= $0.10) to DocParse PAY_TO_ADDRESS and issue or top up a prepaid X-API-Key (dp_live_...). Returns JSON with apiKey, balanceMicroUsdc, and balanceUsd; returns isError=true on invalid, missing, or already-claimed txHash.",
    inputSchema: {
      type: "object",
      required: ["txHash"],
      properties: {
        txHash: {
          type: "string",
          description: "Base Mainnet USDC Transfer transaction hash (0x + 64 hex chars, e.g. '0xabc...')."
        },
        apiKey: {
          type: "string",
          description: "Optional existing dp_live_... key to top up instead of generating a new key."
        }
      }
    },
    annotations: {
      title: "Claim Prepaid Base USDC API Key",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true
    }
  },
  {
    name: "get_api_key_balance",
    title: "Get API Key Credit Balance",
    description: "Free read-only tool to inspect remaining micro-USD balance, total deposits, and call count for a prepaid dp_live_... (USDC) or DF_LIVE_-... (Polar.sh card) API key. Returns JSON balance summary; returns isError=true if the key is missing, invalid, or revoked.",
    inputSchema: {
      type: "object",
      required: ["apiKey"],
      properties: {
        apiKey: {
          type: "string",
          description: "Prepaid API key starting with 'dp_live_' or 'DF_LIVE_' (e.g. 'DF_LIVE_-XXXX-XXXX')."
        }
      }
    },
    annotations: {
      title: "Get API Key Credit Balance",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    }
  },
  {
    name: "parse_pdf_document",
    title: "Parse PDF Document to Markdown",
    description: "Paid ($0.005 USDC via x402 or X-API-Key). Extracts text, page-by-page breakdown, metadata (title/author), and heuristic column tables from a PDF (base64 or public https:// URL, max 5 MB). Returns JSON { format, title, author, pageCount, wordCount, markdown, pages[], tables[], warnings[] }. Returns error JSON (never charged) for invalid PDFs, private URLs, or oversized files.",
    inputSchema: {
      type: "object",
      properties: {
        base64: {
          type: "string",
          description: "Base64-encoded PDF bytes (optional data:application/pdf;base64, prefix allowed). Max 5 MB."
        },
        url: {
          type: "string",
          description: "Public HTTPS URL pointing to a PDF file (e.g. 'https://example.com/report.pdf'). Redirects and private IPs are blocked."
        },
        maxPages: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          description: "Maximum number of text pages to extract (default 50)."
        }
      }
    },
    annotations: {
      title: "Parse PDF Document to Markdown",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    }
  },
  {
    name: "parse_docx_document",
    title: "Parse DOCX Document to Markdown",
    description: "Paid ($0.003 USDC via x402 or X-API-Key). Converts a Microsoft Word .docx file (base64 or public https:// URL, max 5 MB) into clean Markdown preserving headings, bullet lists, paragraphs, and structured tables. Returns JSON { format, headingCount, paragraphCount, wordCount, markdown, tables[], warnings[] }. Returns error JSON (never charged) on invalid archives or blocked URLs.",
    inputSchema: {
      type: "object",
      properties: {
        base64: {
          type: "string",
          description: "Base64-encoded .docx archive bytes (max 5 MB)."
        },
        url: {
          type: "string",
          description: "Public HTTPS URL pointing to a .docx file (e.g. 'https://example.com/contract.docx')."
        }
      }
    },
    annotations: {
      title: "Parse DOCX Document to Markdown",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    }
  },
  {
    name: "parse_xlsx_workbook",
    title: "Parse XLSX Workbook to JSON",
    description: "Paid ($0.003 USDC via x402 or X-API-Key). Converts an Excel .xlsx workbook (base64 or public https:// URL, max 5 MB) into sheet-by-sheet typed JSON records, CSV, and Markdown tables. Returns JSON { format, sheetCount, totalRows, sheets[], warnings[] }. Returns error JSON (never charged) on invalid workbooks or oversized inputs.",
    inputSchema: {
      type: "object",
      properties: {
        base64: {
          type: "string",
          description: "Base64-encoded .xlsx workbook bytes (max 5 MB)."
        },
        url: {
          type: "string",
          description: "Public HTTPS URL pointing to a .xlsx file (e.g. 'https://example.com/data.xlsx')."
        },
        maxRowsPerSheet: {
          type: "integer",
          minimum: 1,
          maximum: 5e3,
          description: "Maximum rows extracted per worksheet (default 500)."
        }
      }
    },
    annotations: {
      title: "Parse XLSX Workbook to JSON",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    }
  },
  {
    name: "extract_document_tables",
    title: "Extract Normalized Tables from Document",
    description: "Paid ($0.005 USDC via x402 or X-API-Key). Auto-detects PDF, DOCX, XLSX, or raw HTML input and returns every table normalized as headers[], rows[][], records[], markdown, and csv. Returns JSON { detectedFormat, tableCount, tables[], warnings[] }. Returns error JSON (never charged) on unsupported formats or blocked URLs.",
    inputSchema: {
      type: "object",
      properties: {
        base64: {
          type: "string",
          description: "Base64-encoded PDF, DOCX, or XLSX bytes (max 5 MB)."
        },
        url: {
          type: "string",
          description: "Public HTTPS URL of a PDF, DOCX, XLSX, or HTML document."
        },
        html: {
          type: "string",
          description: "Raw HTML string containing one or more <table> elements (e.g. '<table><tr><th>Item</th><th>USD</th></tr><tr><td>API</td><td>5</td></tr></table>')."
        }
      }
    },
    annotations: {
      title: "Extract Normalized Tables from Document",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    }
  }
];
var TOOL_PRICES = {
  parse_pdf_document: { route: "/v1/parse/pdf", price: 5e3 },
  parse_docx_document: { route: "/v1/parse/docx", price: 3e3 },
  parse_xlsx_workbook: { route: "/v1/parse/xlsx", price: 3e3 },
  extract_document_tables: { route: "/v1/extract/tables", price: 5e3 }
};
function rpcOk(id, result, extraHeaders = {}) {
  return {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8", ...extraHeaders },
    body: { jsonrpc: "2.0", id: id ?? null, result }
  };
}
function rpcErr(id, code, message, status = 200) {
  return {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: { jsonrpc: "2.0", id: id ?? null, error: { code, message } }
  };
}
async function handleMcpJsonRpc(rawBody, requestUrl, headers, env, store, fetchFn = fetch) {
  let body;
  try {
    body = JSON.parse(rawBody);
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
      serverInfo: { name: env.APP_NAME || "DocParse", version: env.APP_VERSION || "0.1.0" }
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
  const args = params.arguments ?? {};
  const rpcMeta = params._meta && typeof params._meta === "object" ? params._meta : void 0;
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
              portal: "https://digitalfuture.app",
              formats: ["pdf", "docx", "xlsx", "html"],
              paidTools: {
                parse_pdf_document: "$0.005 USDC",
                parse_docx_document: "$0.003 USDC",
                parse_xlsx_workbook: "$0.003 USDC",
                extract_document_tables: "$0.005 USDC"
              },
              cardPaymentUrl: POLAR_CHECKOUT_URL,
              paymentMethods: [
                "x402 v2 / v1 (Base USDC eip155:8453 & Solana USDC solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp) via PAYMENT-SIGNATURE / X-PAYMENT or MCP params._meta['x402/payment']",
                "Prepaid Base USDC API Key (X-API-Key: dp_live_... via claim_usdc_api_key)",
                `Card / Apple Pay Prepaid Key (X-API-Key: DF_LIVE_-... via ${POLAR_CHECKOUT_URL} \u2014 works across all DigitalFuture services)`
              ]
            },
            null,
            2
          )
        }
      ]
    });
  }
  if (toolName === "claim_usdc_api_key") {
    const claim = await claimUsdcApiKey(
      {
        txHash: typeof args.txHash === "string" ? args.txHash : void 0,
        apiKey: typeof args.apiKey === "string" ? args.apiKey : void 0
      },
      env,
      store,
      fetchFn
    );
    await store.recordMetric("/mcp:claim_usdc_api_key", claim.ok ? "free" : "error");
    return rpcOk(body.id, {
      isError: !claim.ok,
      content: [{ type: "text", text: JSON.stringify(claim, null, 2) }]
    });
  }
  if (toolName === "get_api_key_balance") {
    const apiKey = typeof args.apiKey === "string" ? args.apiKey.trim() : "";
    if (!apiKey) {
      return rpcOk(body.id, {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ error: "Field 'apiKey' is required." }) }]
      });
    }
    const rec = isPolarApiKey(apiKey) ? (await resolvePolarApiKey(apiKey, store, fetchFn)).record ?? null : await lookupApiKeyBalance(apiKey, store);
    if (!rec) {
      return rpcOk(body.id, {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ error: "API key not found or inactive." }) }]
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
              callsCount: rec.callsCount
            },
            null,
            2
          )
        }
      ]
    });
  }
  const meta = TOOL_PRICES[toolName];
  if (!meta) {
    return rpcErr(body.id, -32601, `Unknown MCP tool: ${toolName}`);
  }
  const spec = {
    path: `/mcp#${toolName}`,
    method: "POST",
    priceMicroUsdc: meta.price,
    description: `DocParse MCP tool ${toolName}`,
    inputSchema: MCP_TOOLS.find((t) => t.name === toolName)?.inputSchema ?? {},
    outputExample: { format: "pdf", markdown: "# Example" }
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
  let result;
  try {
    const docInput = args;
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
          text: JSON.stringify({ error: err instanceof Error ? err.message : "Document parse failed (not charged)" })
        }
      ]
    });
  }
  const extraHeaders = {};
  if (pay.paid && pay.settle) {
    const settled = await pay.settle();
    if (settled.paymentResponseHeader) extraHeaders["PAYMENT-RESPONSE"] = settled.paymentResponseHeader;
    if (settled.remainingBalanceMicroUsdc !== void 0) {
      extraHeaders["X-DocParse-Balance-MicroUsdc"] = String(settled.remainingBalanceMicroUsdc);
    }
    const route = pay.paymentMethod === "api_key" ? `/mcp:${toolName}:key` : `/mcp:${toolName}`;
    await store.recordMetric(route, "paid", settled.ok ? meta.price : 0);
  } else {
    await store.recordMetric(`/mcp:${toolName}`, "free");
  }
  return rpcOk(body.id, { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] }, extraHeaders);
}

// docparse/src/web/landing.ts
function buildAgentCard(origin, env) {
  return {
    name: env.APP_NAME || "DocParse",
    description: "Deterministic PDF, DOCX, XLSX & HTML parser turning documents and spreadsheets into clean Markdown and normalized JSON/CSV tables for AI agents. Dual-rail x402 v2 (Base & Solana USDC) and Polar.sh card credits.",
    url: origin,
    version: env.APP_VERSION || "0.1.0",
    protocols: {
      mcp: `${origin}/mcp`,
      prepaidUsdcApiKeys: {
        claim: `${origin}/v1/keys/claim`,
        balance: `${origin}/v1/keys/balance`,
        payTo: env.PAY_TO_ADDRESS || DEFAULT_PAY_TO_BASE,
        minDepositUsd: 0.1
      },
      x402: {
        version: 2,
        discovery: `${origin}/.well-known/x402.json`,
        network: env.X402_NETWORK || DEFAULT_NETWORK_BASE,
        asset: env.X402_ASSET || DEFAULT_ASSET_BASE
      }
    },
    capabilities: { streaming: false, pushNotifications: false, stateTransitionHistory: false },
    skills: [
      { id: "parse-pdf", name: "PDF to Markdown & Heuristic Tables", endpoint: `${origin}/v1/parse/pdf`, priceUsd: 5e-3 },
      { id: "parse-docx", name: "DOCX to Markdown & Tables", endpoint: `${origin}/v1/parse/docx`, priceUsd: 3e-3 },
      { id: "parse-xlsx", name: "XLSX Workbook to JSON & CSV", endpoint: `${origin}/v1/parse/xlsx`, priceUsd: 3e-3 },
      { id: "extract-tables", name: "Auto-Detect Document Table Extractor", endpoint: `${origin}/v1/extract/tables`, priceUsd: 5e-3 }
    ]
  };
}
function buildX402DiscoveryJson(origin, env, specs) {
  return {
    x402Version: 2,
    provider: {
      name: env.APP_NAME || "DocParse",
      website: "https://digitalfuture.app",
      repository: "https://github.com/digitalfuture/docparse-x402",
      mcp: `${origin}/mcp`,
      agentCard: `${origin}/.well-known/agent.json`,
      tags: ["pdf", "docx", "xlsx", "markdown", "tables", "documents", "x402", "mcp"]
    },
    facilitator: env.X402_FACILITATOR_URL || DEFAULT_FACILITATOR,
    payTo: env.PAY_TO_ADDRESS || DEFAULT_PAY_TO_BASE,
    network: env.X402_NETWORK || DEFAULT_NETWORK_BASE,
    asset: env.X402_ASSET || DEFAULT_ASSET_BASE,
    networks: [
      { network: env.X402_NETWORK || DEFAULT_NETWORK_BASE, asset: env.X402_ASSET || DEFAULT_ASSET_BASE, payTo: env.PAY_TO_ADDRESS || DEFAULT_PAY_TO_BASE },
      { network: DEFAULT_SOLANA_NETWORK, asset: DEFAULT_SOLANA_ASSET, payTo: env.SOLANA_PAY_TO_ADDRESS || DEFAULT_SOLANA_PAY_TO }
    ],
    endpoints: Object.values(specs).map((r) => ({
      url: `${origin}${r.path}`,
      method: r.method,
      priceUsd: (r.priceMicroUsdc / 1e6).toFixed(3),
      amount: String(r.priceMicroUsdc),
      description: r.description
    }))
  };
}
function buildOpenApiJson(origin, env, specs) {
  const paths = {};
  for (const r of Object.values(specs)) {
    paths[r.path] = {
      [r.method.toLowerCase()]: {
        operationId: r.path.replace(/^\/+|\/+$/g, "").replace(/[^a-zA-Z0-9]+/g, "_"),
        summary: r.description.slice(0, 100),
        description: r.description,
        requestBody: { required: true, content: { "application/json": { schema: r.inputSchema } } },
        responses: {
          "200": { description: "Parsed document result", content: { "application/json": { schema: { type: "object" }, example: r.outputExample } } },
          "402": { description: "Payment Required (x402 v2 Base & Solana USDC, or Polar.sh DF_LIVE_ API key)" }
        },
        "x-payment-info": {
          protocols: [{ x402: {} }],
          price: { mode: "fixed", currency: "USD", amount: (r.priceMicroUsdc / 1e6).toFixed(3) }
        }
      }
    };
  }
  return {
    openapi: "3.1.0",
    info: {
      title: env.APP_NAME || "DocParse",
      version: env.APP_VERSION || "0.1.0",
      description: "Convert PDF, DOCX, XLSX & HTML documents into clean Markdown and normalized JSON/CSV tables for AI agents.",
      contact: { name: "DigitalFuture", email: "contact@pulauberapi.workers.dev", url: "https://digitalfuture.app" }
    },
    servers: [{ url: origin }],
    paths
  };
}
function buildLlmsTxt(origin) {
  return `# DocParse \u2014 PDF, DOCX, XLSX & HTML to Markdown/Tables API for AI Agents

> Zero-dependency Node.js document parser running on Google Cloud Run. Converts PDF, DOCX, XLSX & HTML into clean Markdown, JSON records, and CSV tables. Never charged on errors.

## Discovery & Free Demo
- Portal: https://digitalfuture.app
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
function renderLandingHtml(origin, env) {
  const version = env.APP_VERSION || "0.1.0";
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="color-scheme" content="dark" />
  <title>DocParse \u2014 PDF, DOCX, XLSX &amp; HTML to Markdown API | DigitalFuture</title>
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
    <span class="badge">DigitalFuture \xB7 Cloud Run \xB7 x402 v2 (Base &amp; Solana USDC) \xB7 MCP v${version}</span>
    <h1>DocParse</h1>
    <p class="sub">Convert PDF, DOCX, XLSX &amp; HTML documents into clean Markdown, typed JSON records, and CSV tables for autonomous AI agents. Zero external API dependencies, SSRF-hardened, never charged on errors.</p>
    <div class="cta">
      <div style="max-width:560px">
        <div style="font-weight:700;color:#f8fafc;margin-bottom:4px">Buy Prepaid API Credits by Card ($5 / $10 / $20)</div>
        <div style="font-size:13px;color:#94a3b8">Visa, Mastercard, or Apple Pay via Polar.sh \u2014 instant <code>X-API-Key: DF_LIVE_-...</code> valid across all DigitalFuture REST &amp; Remote MCP services.</div>
      </div>
      <a class="btn" href="${POLAR_CHECKOUT_URL}" target="_blank" rel="noopener">Buy Credits \u2192</a>
    </div>
    <div class="links">
      <a href="https://digitalfuture.app">\u2190 DigitalFuture Hub</a>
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

// docparse/src/server.ts
var __dirname = path.dirname(fileURLToPath(import.meta.url));
var MAX_BODY_BYTES = 8 * 1024 * 1024;
var ROUTE_SPECS = {
  "/v1/parse/pdf": {
    path: "/v1/parse/pdf",
    method: "POST",
    priceMicroUsdc: 5e3,
    description: "Parse a PDF (base64 or https:// URL, max 5 MB) into clean Markdown, page breakdown, metadata & heuristic tables.",
    inputSchema: { type: "object", properties: { base64: { type: "string" }, url: { type: "string" }, maxPages: { type: "integer" } } },
    outputExample: { format: "pdf", pageCount: 1, markdown: "# Invoice", tables: [] }
  },
  "/v1/parse/docx": {
    path: "/v1/parse/docx",
    method: "POST",
    priceMicroUsdc: 3e3,
    description: "Parse a Microsoft Word .docx (base64 or https:// URL, max 5 MB) into clean Markdown with headings, lists & tables.",
    inputSchema: { type: "object", properties: { base64: { type: "string" }, url: { type: "string" } } },
    outputExample: { format: "docx", headingCount: 1, markdown: "# Contract", tables: [] }
  },
  "/v1/parse/xlsx": {
    path: "/v1/parse/xlsx",
    method: "POST",
    priceMicroUsdc: 3e3,
    description: "Parse an Excel .xlsx workbook (base64 or https:// URL, max 5 MB) into sheet-by-sheet typed JSON records, Markdown & CSV.",
    inputSchema: { type: "object", properties: { base64: { type: "string" }, url: { type: "string" }, maxRowsPerSheet: { type: "integer" } } },
    outputExample: { format: "xlsx", sheetCount: 1, totalRows: 2, sheets: [] }
  },
  "/v1/extract/tables": {
    path: "/v1/extract/tables",
    method: "POST",
    priceMicroUsdc: 5e3,
    description: "Auto-detect PDF, DOCX, XLSX, or HTML and extract normalized JSON tables, Markdown, and CSV.",
    inputSchema: { type: "object", properties: { base64: { type: "string" }, url: { type: "string" }, html: { type: "string" } } },
    outputExample: { detectedFormat: "html", tableCount: 1, tables: [] }
  }
};
var CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key, PAYMENT-SIGNATURE, X-PAYMENT",
  "Access-Control-Expose-Headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-DocParse-Balance-MicroUsdc"
};
function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, {
    ...CORS_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    ...extraHeaders
  });
  res.end(JSON.stringify(data, null, 2));
}
function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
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
function getOrigin(req, env) {
  if (env.PUBLIC_ORIGIN) return env.PUBLIC_ORIGIN.replace(/\/+$/, "");
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "localhost:8080");
  const proto = String(req.headers["x-forwarded-proto"] || (host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https"));
  return `${proto}://${host}`;
}
function createDocParseServer(deps = {}) {
  const store = deps.store ?? new MemoryDocParseStore();
  const fetchFn = deps.fetchFn ?? fetch;
  const env = deps.env ?? process.env;
  let faviconBuf = null;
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
        metrics: await store.getMetricsSummary()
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
          ""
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
        const body = JSON.parse(await readRawBody(req));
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
      const rec = isPolarApiKey(apiKey) ? (await resolvePolarApiKey(apiKey, store, fetchFn)).record ?? null : await lookupApiKeyBalance(apiKey, store);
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
        callsCount: rec.callsCount
      });
      return;
    }
    if (method === "POST" && pathname === "/demo/parse") {
      try {
        const body = JSON.parse(await readRawBody(req));
        if (typeof body.base64 === "string" && body.base64.length > 28e4) {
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
      let body;
      try {
        body = JSON.parse(await readRawBody(req));
      } catch {
        await store.recordMetric(pathname, "error");
        sendJson(res, 400, { error: "Invalid JSON body (not charged)" });
        return;
      }
      let result;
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
      const extraHeaders = {};
      if (pay.paid && pay.settle) {
        const settled = await pay.settle();
        if (settled.paymentResponseHeader) extraHeaders["PAYMENT-RESPONSE"] = settled.paymentResponseHeader;
        if (settled.remainingBalanceMicroUsdc !== void 0) {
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
var isMain = !process.env.NODE_TEST_CONTEXT && Boolean(process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url));
if (isMain) {
  const port = Number(process.env.PORT || 8080);
  const server = createDocParseServer();
  server.listen(port, "0.0.0.0", () => {
    console.log(`DocParse listening on :${port}`);
  });
}
export {
  ROUTE_SPECS,
  createDocParseServer
};
