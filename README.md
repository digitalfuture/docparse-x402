# DocParse — PDF, DOCX, XLSX & HTML to Markdown & JSON Tables (`x402` + `MCP`)

[![DocParse — Serverdex Report Card](https://serverdex.io/server/io-github-digitalfuture-docparse-x402/report-badge.svg)](https://serverdex.io/server/io-github-digitalfuture-docparse-x402?utm_source=report-badge)
Zero-dependency Node.js document parser engineered for **Google Cloud Run Starter Tier** (`--no-build`), AI agents, and Remote MCP clients. Follows the **DigitalFuture TDQS 4.5+ standard** (7 `verb_noun` annotated MCP tools).

## Payment Options
- **Card / Apple Pay (`$5 / $10 / $20`, shared across all DigitalFuture APIs):** [Polar.sh Checkout](https://buy.polar.sh/polar_cl_FJa66QZyMpP1QpVxGxYcrYiz4Qd4GBmGywNSV1uySi6) → `X-API-Key: DF_LIVE_-...`
- **Dual-Rail `x402 v2` USDC (Pay-Per-Call, Zero API Key):**
  - Base Mainnet (`eip155:8453`): `0x09E9519dC2b8492E5A272945e15d70199B8aF6B4`
  - Solana Mainnet (`solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`): `5Krb4iAfhSUapx3Bq6P21WDRLGgCkpGPfHMexaM1kqKy`
- **📦 Offline Standalone Skill ($6 on Agensi.io):** https://www.agensi.io/skills/offline-pdf-docx-xlsx-html-to-markdown-table-parser
- **Document & Compliance Pro Pack ($12, save 37% — DocParse + DocForge + SanctionsGuard):** https://www.agensi.io/bundles/document-compliance-pro-pack-pdf-docx-xlsx-sanctions-aml
- **Agents Index (Verified Partner):** https://agentsindex.org/agents/io-github-digitalfuture-docparse-x402/ ([Leave a review](https://agentsindex.org/review/?agent=io-github-digitalfuture-docparse-x402&invite=7d0da7e164e05853))
- **🚀 30-Second Quickstart (Claude Code, Cursor, LangGraph, OpenAI Agents):** https://github.com/digitalfuture/mcp-x402-quickstart

[![DocParse MCP connector](https://glama.ai/mcp/connectors/io.github.digitalfuture/docparse-x402/badges/score.svg)](https://glama.ai/mcp/connectors/io.github.digitalfuture/docparse-x402)
[![DocParse on x402-list](https://x402-list.com/badge/docparse.svg)](https://x402-list.com/services/docparse?utm_source=badge&utm_medium=referral&utm_campaign=embed)
[![DocParse uptime on x402-list](https://x402-list.com/badge/docparse.svg?data=uptime)](https://x402-list.com/services/docparse?utm_source=badge&utm_medium=referral&utm_campaign=embed)

## Endpoints & MCP Tools
| Endpoint | MCP Tool (`verb_noun`) | Price (USDC) | Description |
| :--- | :--- | :---: | :--- |
| `POST /demo/parse` | — | **Free** | HTML table extraction or <= 200 KB doc preview |
| `POST /v1/parse/pdf` | `parse_pdf_document` | **$0.005** | PDF text streams, page breakdown, metadata & heuristic tables |
| `POST /v1/parse/docx` | `parse_docx_document` | **$0.003** | Word `.docx` headings, lists, paragraphs & tables to Markdown |
| `POST /v1/parse/xlsx` | `parse_xlsx_workbook` | **$0.003** | Excel `.xlsx` worksheets to typed JSON records, Markdown & CSV |
| `POST /v1/extract/tables` | `extract_document_tables` | **$0.005** | Auto-detect PDF/DOCX/XLSX/HTML → normalized JSON tables + CSV |
| `POST /v1/keys/claim` | `claim_usdc_api_key` | **Free** | Claim prepaid `dp_live_...` key from Base USDC transfer |
| `GET /v1/keys/balance` | `get_api_key_balance` | **Free** | Check remaining balance (`dp_live_` or `DF_LIVE_`) |

## Run Locally / Deploy to Cloud Run
```bash
npm start   # runs node dist/server.mjs on $PORT (default 8080)
npm test    # runs unit & HTTP integration tests
```

## License
MIT
