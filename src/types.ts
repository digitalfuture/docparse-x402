export interface Env {
  APP_NAME?: string;
  APP_VERSION?: string;
  PAY_TO_ADDRESS?: string;
  SOLANA_PAY_TO_ADDRESS?: string;
  SOLANA_FEE_PAYER?: string;
  X402_NETWORK?: string;
  X402_ASSET?: string;
  X402_FACILITATOR_URL?: string;
  X402_FACILITATOR_AUTH?: string;
  X402_ENABLED?: string;
  BASE_RPC_URL?: string;
  PUBLIC_ORIGIN?: string;
}

export interface ApiKeyRecord {
  keyHash: string;
  keyPrefix: string;
  balanceMicroUsdc: number;
  totalDepositedMicroUsdc: number;
  totalSpentMicroUsdc: number;
  callsCount: number;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface UsdcClaimRecord {
  txHash: string;
  keyHash: string;
  payerAddress: string;
  amountMicroUsdc: number;
  claimedAt: string;
}

export interface ExtractedTable {
  index: number;
  name?: string;
  headers: string[];
  rows: string[][];
  records: Array<Record<string, string>>;
  markdown: string;
  csv: string;
}

export interface ParsePdfResult {
  format: "pdf";
  title: string | null;
  author: string | null;
  pageCount: number;
  wordCount: number;
  charCount: number;
  markdown: string;
  pages: Array<{ page: number; text: string }>;
  tables: ExtractedTable[];
  warnings: string[];
}

export interface ParseDocxResult {
  format: "docx";
  headingCount: number;
  paragraphCount: number;
  wordCount: number;
  charCount: number;
  markdown: string;
  tables: ExtractedTable[];
  warnings: string[];
}

export interface ParseXlsxSheet {
  name: string;
  rowCount: number;
  columnCount: number;
  headers: string[];
  rows: string[][];
  records: Array<Record<string, string | number | boolean | null>>;
  markdown: string;
  csv: string;
}

export interface ParseXlsxResult {
  format: "xlsx";
  sheetCount: number;
  totalRows: number;
  sheets: ParseXlsxSheet[];
  warnings: string[];
}

export interface ExtractTablesResult {
  detectedFormat: "pdf" | "docx" | "xlsx" | "html";
  tableCount: number;
  tables: ExtractedTable[];
  warnings: string[];
}

export interface MetricEntry {
  day: string;
  route: string;
  paid_calls: number;
  free_calls: number;
  challenges_402: number;
  errors: number;
  revenue_micro_usdc: number;
}
