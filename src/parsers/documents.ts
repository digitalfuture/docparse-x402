import { inflateSync } from "node:zlib";
import { readZipEntries } from "./zip.js";
import type {
  ExtractTablesResult,
  ExtractedTable,
  ParseDocxResult,
  ParsePdfResult,
  ParseXlsxResult,
  ParseXlsxSheet,
} from "../types.js";

const MAX_FILE_BYTES = 5 * 1024 * 1024; // 5 MB
const FETCH_TIMEOUT_MS = 10_000;

export interface DocumentInput {
  url?: string;
  base64?: string;
  html?: string;
  maxPages?: number;
  maxRowsPerSheet?: number;
}

function isPrivateOrBlockedHost(hostname: string): boolean {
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

export async function loadDocumentBuffer(
  input: DocumentInput,
  fetchFn: typeof fetch = fetch,
  maxBytes = MAX_FILE_BYTES
): Promise<Buffer> {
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
    let parsed: URL;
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
        headers: { "User-Agent": "DocParse-Agent/0.1 (+https://digitalfuture.cloud.run)" },
        signal: controller.signal,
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

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&amp;/g, "&");
}

function csvEscape(cell: string): string {
  if (/[",\r\n]/.test(cell)) return `"${cell.replace(/"/g, '""')}"`;
  return cell;
}

function mdCell(cell: string): string {
  return cell.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

export function buildTableObject(rawRows: string[][], index: number, name?: string): ExtractedTable {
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
    const rec: Record<string, string> = {};
    for (let i = 0; i < uniqueHeaders.length; i += 1) {
      rec[uniqueHeaders[i]] = r[i] ?? "";
    }
    return rec;
  });

  const mdLines: string[] = [];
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
    ...(name ? { name } : {}),
    headers: uniqueHeaders,
    rows: dataRows,
    records,
    markdown: mdLines.join("\n"),
    csv: csvLines.join("\n"),
  };
}

function countWords(text: string): number {
  const toks = text.trim().split(/\s+/).filter(Boolean);
  return toks.length;
}

// --- DOCX Parser (pure Node.js zlib + XML) ---
function extractDocxParagraphText(pXml: string): string {
  const parts: string[] = [];
  const tokenRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\s*\/>|<w:br\s*\/>/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(pXml)) !== null) {
    if (m[0].startsWith("<w:tab")) parts.push("\t");
    else if (m[0].startsWith("<w:br")) parts.push("\n");
    else parts.push(decodeXmlEntities(m[1]));
  }
  return parts.join("").trim();
}

export function parseDocxBuffer(buf: Buffer): ParseDocxResult {
  const files = readZipEntries(buf);
  const docXmlBuf = files.get("word/document.xml");
  if (!docXmlBuf) {
    throw new Error("Invalid DOCX file: missing word/document.xml.");
  }
  const xml = docXmlBuf.toString("utf8");
  const bodyMatch = xml.match(/<w:body[^>]*>([\s\S]*?)<\/w:body>/);
  const bodyXml = bodyMatch ? bodyMatch[1] : xml;

  const tables: ExtractedTable[] = [];
  const mdBlocks: string[] = [];
  let headingCount = 0;
  let paragraphCount = 0;
  const warnings: string[] = [];

  // Walk top-level <w:p> and <w:tbl> blocks in document order
  const blockRe = /<w:tbl(?:\s[^>]*)?>[\s\S]*?<\/w:tbl>|<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g;
  let match: RegExpExecArray | null;
  while ((match = blockRe.exec(bodyXml)) !== null) {
    const block = match[0];
    if (block.startsWith("<w:tbl")) {
      const trMatches = block.match(/<w:tr(?:\s[^>]*)?>[\s\S]*?<\/w:tr>/g) ?? [];
      const rows: string[][] = [];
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
    warnings,
  };
}

// --- XLSX Parser (pure Node.js zlib + XML) ---
function colLettersToIndex(letters: string): number {
  let idx = 0;
  for (const ch of letters.toUpperCase()) {
    idx = idx * 26 + (ch.charCodeAt(0) - 64);
  }
  return idx - 1;
}

function parseSharedStrings(xml: string): string[] {
  const out: string[] = [];
  const siRe = /<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g;
  let m: RegExpExecArray | null;
  while ((m = siRe.exec(xml)) !== null) {
    const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
    const chunks: string[] = [];
    let tm: RegExpExecArray | null;
    while ((tm = tRe.exec(m[1])) !== null) {
      chunks.push(decodeXmlEntities(tm[1]));
    }
    out.push(chunks.join(""));
  }
  return out;
}

function parseCellValue(cellXml: string, type: string, shared: string[]): string | number | boolean | null {
  if (type === "inlineStr") {
    const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
    const chunks: string[] = [];
    let tm: RegExpExecArray | null;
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

export function parseXlsxBuffer(buf: Buffer, maxRowsPerSheet = 500): ParseXlsxResult {
  const files = readZipEntries(buf);
  const wbBuf = files.get("xl/workbook.xml");
  if (!wbBuf) {
    throw new Error("Invalid XLSX file: missing xl/workbook.xml.");
  }
  const wbXml = wbBuf.toString("utf8");
  const sharedBuf = files.get("xl/sharedStrings.xml");
  const shared = sharedBuf ? parseSharedStrings(sharedBuf.toString("utf8")) : [];

  const relsBuf = files.get("xl/_rels/workbook.xml.rels");
  const relMap = new Map<string, string>();
  if (relsBuf) {
    const rRe = /<Relationship\b([^>]+)\/?>/g;
    let rm: RegExpExecArray | null;
    while ((rm = rRe.exec(relsBuf.toString("utf8"))) !== null) {
      const id = (rm[1].match(/Id="([^"]+)"/) || [])[1];
      const target = (rm[1].match(/Target="([^"]+)"/) || [])[1];
      if (id && target) {
        const clean = target.replace(/^\/+/, "");
        relMap.set(id, clean.startsWith("xl/") ? clean : `xl/${clean}`);
      }
    }
  }

  const sheetDefs: Array<{ name: string; path: string }> = [];
  const sRe = /<sheet\b([^>]+)\/?>/g;
  let sm: RegExpExecArray | null;
  let fallbackIdx = 1;
  while ((sm = sRe.exec(wbXml)) !== null) {
    const name = decodeXmlEntities((sm[1].match(/name="([^"]+)"/) || [])[1] || `Sheet${fallbackIdx}`);
    const rid = (sm[1].match(/r:id="([^"]+)"/) || [])[1];
    const resolved = (rid && relMap.get(rid)) || `xl/worksheets/sheet${fallbackIdx}.xml`;
    sheetDefs.push({ name, path: resolved });
    fallbackIdx += 1;
  }

  const sheets: ParseXlsxSheet[] = [];
  const warnings: string[] = [];
  let totalRows = 0;

  for (const def of sheetDefs) {
    const sBuf = files.get(def.path);
    if (!sBuf) continue;
    const sXml = sBuf.toString("utf8");
    const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
    const rawTypedRows: Array<Array<string | number | boolean | null>> = [];
    let maxCol = 0;
    let rm: RegExpExecArray | null;

    while ((rm = rowRe.exec(sXml)) !== null) {
      if (rawTypedRows.length >= maxRowsPerSheet) {
        warnings.push(`Sheet '${def.name}' truncated at ${maxRowsPerSheet} rows.`);
        break;
      }
      const cRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
      const rowArr: Array<string | number | boolean | null> = [];
      let cm: RegExpExecArray | null;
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
      const padded = r.map((v) => (v === null || v === undefined ? "" : String(v)));
      while (padded.length < maxCol) padded.push("");
      return padded;
    });
    const tbl = buildTableObject(strRows, sheets.length, def.name);
    const typedRecords: Array<Record<string, string | number | boolean | null>> = [];
    for (let ri = 1; ri < rawTypedRows.length; ri += 1) {
      const rec: Record<string, string | number | boolean | null> = {};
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
      csv: tbl.csv,
    });
  }

  return {
    format: "xlsx",
    sheetCount: sheets.length,
    totalRows,
    sheets,
    warnings,
  };
}

// --- PDF Parser (pure Node.js zlib + PDF text operator decoder) ---
function decodePdfLiteralString(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) break;
    i += 1;
    if (next === "n") out += "\n";
    else if (next === "r") out += "\r";
    else if (next === "t") out += "\t";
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

function decodePdfHexString(hex: string): string {
  const clean = hex.replace(/\s+/g, "");
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const bytes = Buffer.from(padded, "hex");
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let s = "";
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      s += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
    }
    return s;
  }
  return bytes.toString("latin1");
}

function extractTextFromContentStream(streamText: string): string[] {
  const lines: string[] = [];
  const btRe = /BT\b([\s\S]*?)ET\b/g;
  let bm: RegExpExecArray | null;
  while ((bm = btRe.exec(streamText)) !== null) {
    const block = bm[1];
    let currentLine = "";
    let i = 0;
    while (i < block.length) {
      const ch = block[i];
      if (ch === "(") {
        // Parse balanced literal string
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
      // Kerning adjustments inside TJ arrays like (Hello) -250 (World)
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

function detectHeuristicTables(text: string): ExtractedTable[] {
  const lines = text.split(/\r?\n/);
  const tables: ExtractedTable[] = [];
  let bucket: string[][] = [];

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
    const parts = line.includes("\t")
      ? line.split("\t").map((s) => s.trim())
      : line.split(/\s{2,}|\s+\|\s+/).map((s) => s.trim());
    if (parts.length >= 2) {
      bucket.push(parts);
    } else {
      flush();
    }
  }
  flush();
  return tables;
}

export function parsePdfBuffer(buf: Buffer, maxPages = 50): ParsePdfResult {
  const latin = buf.toString("latin1");
  if (!latin.startsWith("%PDF-")) {
    throw new Error("Invalid PDF file: missing %PDF- header.");
  }

  const titleMatch = latin.match(/\/Title\s*\(([^)]{1,200})\)/);
  const authorMatch = latin.match(/\/Author\s*\(([^)]{1,200})\)/);
  const title = titleMatch ? decodePdfLiteralString(titleMatch[1]).trim() || null : null;
  const author = authorMatch ? decodePdfLiteralString(authorMatch[1]).trim() || null : null;

  const pages: Array<{ page: number; text: string }> = [];
  const warnings: string[] = [];
  const streamToken = Buffer.from("stream", "latin1");
  const endStreamToken = Buffer.from("endstream", "latin1");

  let cursor = 0;
  let streamIdx = 0;
  while (cursor < buf.length && streamIdx < 500) {
    const sPos = buf.indexOf(streamToken, cursor);
    if (sPos === -1) break;
    // Skip "endstream" hits
    if (sPos >= 3 && buf.subarray(sPos - 3, sPos).toString("latin1") === "end") {
      cursor = sPos + 6;
      continue;
    }
    const dictSlice = latin.slice(Math.max(0, sPos - 400), sPos);
    let dataStart = sPos + 6;
    if (buf[dataStart] === 0x0d && buf[dataStart + 1] === 0x0a) dataStart += 2;
    else if (buf[dataStart] === 0x0a || buf[dataStart] === 0x0d) dataStart += 1;

    const ePos = buf.indexOf(endStreamToken, dataStart);
    if (ePos === -1) break;
    let dataEnd = ePos;
    if (buf[dataEnd - 2] === 0x0d && buf[dataEnd - 1] === 0x0a) dataEnd -= 2;
    else if (buf[dataEnd - 1] === 0x0a || buf[dataEnd - 1] === 0x0d) dataEnd -= 1;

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

  const markdown = pages
    .map((p) => (pages.length > 1 ? `## Page ${p.page}\n\n${p.text}` : p.text))
    .join("\n\n")
    .trim();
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
    warnings,
  };
}

// --- HTML Table Extractor ---
function stripHtmlTags(html: string): string {
  return decodeXmlEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<[^>]+>/g, "")
      .replace(/\s+/g, " ")
      .trim()
  );
}

export function extractHtmlTables(html: string): ExtractedTable[] {
  const tables: ExtractedTable[] = [];
  const tRe = /<table\b[^>]*>([\s\S]*?)<\/table>/gi;
  let tm: RegExpExecArray | null;
  while ((tm = tRe.exec(html)) !== null) {
    const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
    const rows: string[][] = [];
    let rm: RegExpExecArray | null;
    while ((rm = trRe.exec(tm[1])) !== null) {
      const cRe = /<(?:th|td)\b[^>]*>([\s\S]*?)<\/(?:th|td)>/gi;
      const row: string[] = [];
      let cm: RegExpExecArray | null;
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

export async function extractDocumentTables(
  input: DocumentInput,
  fetchFn: typeof fetch = fetch
): Promise<ExtractTablesResult> {
  if (typeof input.html === "string" && input.html.trim()) {
    const tables = extractHtmlTables(input.html);
    return {
      detectedFormat: "html",
      tableCount: tables.length,
      tables,
      warnings: tables.length === 0 ? ["No <table> elements found in HTML input."] : [],
    };
  }

  const buf = await loadDocumentBuffer(input, fetchFn);
  if (buf.subarray(0, 5).toString("latin1") === "%PDF-") {
    const pdf = parsePdfBuffer(buf, input.maxPages ?? 50);
    return { detectedFormat: "pdf", tableCount: pdf.tables.length, tables: pdf.tables, warnings: pdf.warnings };
  }
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    const files = readZipEntries(buf);
    if (files.has("word/document.xml")) {
      const docx = parseDocxBuffer(buf);
      return { detectedFormat: "docx", tableCount: docx.tables.length, tables: docx.tables, warnings: docx.warnings };
    }
    if (files.has("xl/workbook.xml")) {
      const xlsx = parseXlsxBuffer(buf, input.maxRowsPerSheet ?? 500);
      const tables = xlsx.sheets.map((s, idx) =>
        buildTableObject([s.headers, ...s.rows], idx, s.name)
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
