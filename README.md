# Disk Crate — Cover Album & Checklist (`disk-crate`)

A mobile-first, zero-dependency web application (formerly **CD Hunt**) for hunting physical CDs/music releases across stores and tracking crate checklists, hosted as a static site on GitHub Pages (`https://dopingus-build.github.io/disk-crate/`).

Catalog metadata lives externally (such as the companion flat repository [`dopingus-build/cd-metadata`](https://github.com/dopingus-build/cd-metadata), which hosts `index.json` and `2026-japan.json`). Users can pick a built-in preset, paste a direct JSON file URL or bare GitHub metadata repository URL, or load a local `.json` file from their device.

> **Roadmap Status:** Architecture specifications live in [`docs/plans/OVERVIEW.md`](./docs/plans/OVERVIEW.md) (Phases 0–3c completed: Rename, Track Lists, Owned Collection, Opt-In Barcode / Spine PP-OCRv4 / Front-Cover MobileCLIP-S0 Visual Matcher on `scanner-assets-v4`, Offline App-Shell PWA & 4-Theme Token System).

## Key Features

- **Google-Sheet-Only Mode (Zero-JSON UX) + Hybrid Overlay + Offline JSON Cache:** Paste any public Google Sheet URL directly into Disk Crate (or upload a local `.csv` file) without creating a JSON file or GitHub metadata repository. `disk-crate` parses the Sheet client-side via [`js/sheet-adapter.js`](./js/sheet-adapter.js), caches both Google Sheet CSVs (`_sheet_csv_v1`) and remote JSON/hybrid catalogs (`_catalog_json_v1`) locally for offline shop visits, and preserves your local/D1 checkmarks and unchecks on subsequent reloads. You can also keep a durable JSON snapshot in `cd-metadata` paired with `meta.googleSheetUrl` for live overlay + new row merging.
- **Pluggable Metadata Loader (Google Sheets, JSON & GitHub):** Paste a public Google Sheet URL (auto-converted from `/edit` to `/export?format=csv`), pick presets from `cd-metadata/index.json`, paste a direct catalog JSON URL (GitHub `blob`/`raw` URLs auto-convert to `raw.githubusercontent.com`), paste a bare GitHub repository or `/tree/<branch>` URL to load its `index.json` presets, or load a local `.json`/`.csv` file (`js/app-catalog-loader.js`). Once the Worker Service Account is configured, Disk Crate's Catalog Loader displays the bot email (`sheetSync.serviceAccountEmail`) with a **Copy Bot Email** button for one-click **Editor** sharing.
- **Deep Links, Agent Status Link & Auto-Restore:** URL-loaded catalogs sync to `?catalog=<url>`, persist in `localStorage` (`cd_hunt_catalog_url_v1`), and include **Copy Share Link**, **Backup** JSON download/upload (`hunt-backup.json`) with Undo toast restore guardrail, plus **Agent Link** (when signed in) to copy a semi-private read-only `/api/share/<token>?format=markdown` URL for AI / LLM agents without sharing GitHub credentials.
- **Isolated Storage per Catalog:** Progress, cover caches, view mode, sort order, and banner dismissal are automatically namespaced (`deriveStoragePrefix`) so separate catalogs never collide in `localStorage`.
- **Schema Validation (`schemaVersion: 1`):** Loaded catalogs are validated client-side by `js/validate.js` against [`schemas/catalog.v1.schema.json`](./schemas/catalog.v1.schema.json).
- **Multi-Disc Track Lists, Mode-Scoped Sorting & Track Search:** Optional `tracks[]`, `barcode`, and `mbid` schema fields, lazy on-demand MusicBrainz (`1 req/s`) / Apple iTunes track fetching cached locally in IndexedDB (`disk_crate_db_v1`), fast paste/edit manual overrides inside **Crate Flip** (`js/app-lightbox.js`), independent Hunt vs Collection sort selectors (`#sortSelect`), and debounced live track-title search (`#searchInput` with immediate Enter/Clear flush) across Grid and 1-Column views (`js/db.js`, `js/track-resolver.js`).
- **Opt-In Camera Scanner (Phases 3a–3c) & Owned Collection:** Dedicated **Collection** mode (`Hunt | Collection`) with IndexedDB storage, Collection stats summary strip (`#collectionStatsBar`), Undo toast guardrails for clear/import/delete actions, incremental D1 `sync_seq` sync, lossless JSON + 11-column CSV export (`owned-collection.csv`) + Google Sheet backup, Hunt ↔ Owned overlap badges + 1-click graduation (`js/collection.js`), plus zero-cost opt-in **Scan** modal (`js/scanner-bridge.js`, `js/scanner-manager.js`, `js/scanner-decoders.js`, `js/scanner-dom.js`, `js/scanner-hud.js`, `js/scanner-cover-flow.js`, `js/scanner-camera.js`, `js/scanner-worker-client.js`, `js/scanner-ui.js`, `js/scanner-worker.js`) featuring SHA-256 verified Cache Storage (`disk-crate-scanner-assets-v1`, `scanner-assets-v4` packs), 1-click Wipe, live JAN-13/EAN-13/EAN-8/UPC-A decoding (`BarcodeDetector` or `zxing-wasm`), offline PP-OCRv4 spine catalog OCR, MobileCLIP-S0 Front-Cover visual matching + Google Lens round-trip, online MusicBrainz/iTunes HUD enrichment, and a Rapid Batch Queue Tray.
- **Offline App-Shell PWA, Strict CSP & 4-Theme Design System:** Service Worker (`sw.js`, `disk-crate-app-shell-v5` with 3s lie-fi network timeout fallback), `manifest.webmanifest` with Android `share_target` support, strict CSP (`script-src 'self'`, `style-src 'self'`) with synchronous pre-paint `js/theme-init.js` + `defer` core scripts, keyboard/ARIA accessibility (skip link, modal focus trapping + backdrop dismissal, card `Enter`/`Space` activation, `aria-pressed` toggles), `@media print` catalog sheets, `prefers-reduced-motion` support, and tokenized theming in [`css/tokens.css`](./css/tokens.css) (`Obi Dark`, `Washi Light`, `Crate Sepia`, `Shibuya Night`, and `Auto`).
- **通常盤-Priority Cover Art Resolution:** Instant offline SVG jewel-case + obi strip covers (`buildJewelCaseDataURI`), lazy two-stage resolution via MusicBrainz/Cover Art Archive (`mbEditions`) and Apple iTunes Search API (`itunesQuery` + `requiredGroups`), multi-edition carousel, and separation of `digitalOnly: true` tracks from the physical shelf-hunting counter.

## Project Structure

```text
disk-crate/
├── .agents/skills/
│   └── disk-crate-catalog/SKILL.md # Vendor-neutral agent skill for catalog & sheet curation
├── .github/workflows/
│   ├── deploy-pages.yml           # Builds & publishes Pages artifact + verified scanner release assets
│   ├── test.yml                   # CI running unit, integration, & system tests
│   ├── e2e-browser.yml            # CI running headless Chromium browser E2E suite
│   ├── smoke-live.yml             # Post-deploy (workflow_run) & scheduled smoke checks against live Pages + Worker
│   └── worker-ci.yml              # CI running Wrangler dry-run bundle compilation checks
├── .gitignore
├── .nojekyll                      # Bypass Jekyll on GitHub Pages
├── AGENTS.md                      # Repository instructions & non-negotiables for coding agents
├── README.md
├── index.html                     # Main app HTML shell & Catalog Loader screen
├── manifest.webmanifest           # PWA manifest (standalone install & Android share_target)
├── sw.js                          # Offline app-shell Service Worker (precaches core shell only)
├── icons/                         # PWA raster (180/192/512px) and SVG app icons
├── css/
│   ├── tokens.css                 # Shared design tokens & 4-theme definitions (Obi Dark, Washi Light, Crate Sepia, Shibuya Night)
│   ├── styles.css                 # Core layout, header, search/filter rail, & notices
│   ├── cards.css                  # Grid, 1-Column, badges, & album card styles
│   ├── modals.css                 # Crate Flip lightbox, Collection forms, backup modals & animations
│   └── scanner.css                # Lazily loaded opt-in scanner modal & viewfinder styles
├── js/
│   ├── theme-init.js              # Pre-paint theme + meta theme-color initializer (strict CSP safe)
│   ├── validate.js                # Versioned schema validator, GitHub & Google Sheets URL normalizer
│   ├── storage.js                 # Sandbox-safe localStorage wrapper & derived key prefixing
│   ├── db.js                      # IndexedDB track cache, Owned DB, sync meta, & cover index with memory fallback
│   ├── cover-resolver.js          # Offline SVG obi generator + MusicBrainz/iTunes cover lookup
│   ├── track-resolver.js          # Multi-disc MusicBrainz/iTunes track resolver, paste parser & variant matcher
│   ├── config.js                  # Static frontend sync endpoint config (window.DiskCrate.config)
│   ├── sync.js                    # GitHub session JWT handling, Hunt state merge, & incremental Collection sync
│   ├── sheet-adapter.js           # 9-column Hunt CSV overlay & 11-column Owned Collection CSV parser/exporter
│   ├── collection.js              # Owned Collection domain model, stats engine, Hunt↔Owned matcher & graduation
│   ├── app-render.js              # Pure HTML/DOM rendering helpers (cards, 1-Col rows, stats strip, focus trap, Lightbox)
│   ├── app-sync.js                # Auth session UI, debounced cloud push/pull, Owned delta sync & Sheet auto-sync
│   ├── app-media.js               # Cover resolution queue, IntersectionObserver loader, variant carousel & track editor
│   ├── app-collection-modals.js   # Owned release form modal, MB/iTunes lookup, graduation, JSON/CSV & Sheet backup UI
│   ├── app-catalog-loader.js      # Remote/local catalog & index loader, offline cache fallback, share URL & bot banner
│   ├── app-lightbox.js            # Crate Flip lightbox controller, track panel binding & custom cover saver
│   ├── app.js                     # App state shell, navigation, debounced search, keyboard/modal lifecycle & lazy scanner loader
│   ├── scanner-bridge.js          # Lazily loaded bridge between app state and Camera Scanner UI
│   ├── scanner-manager.js         # Lazily loaded manifest, SHA-256 Cache Storage manager & Wipe API
│   ├── scanner-decoders.js        # Lazily loaded GS1 barcode, spine OCR post-processor, cover ranker & Batch Queue
│   ├── scanner-dom.js             # Lazily loaded scanner modal shell, gate, viewfinder & HUD markup builders
│   ├── scanner-hud.js             # Lazily loaded HUD resolution cards, duplicate warnings & Batch Queue controller
│   ├── scanner-cover-flow.js      # Lazily loaded MobileCLIP-S0 cover index sync, capture, & Google Lens flow
│   ├── scanner-camera.js          # Lazily loaded camera stream, torch, hardware/digital zoom & pinch controller
│   ├── scanner-worker-client.js   # Lazily loaded Web Worker lifecycle, native BarcodeDetector & ORT init client
│   ├── scanner-ui.js              # Lazily loaded scanner modal orchestrator & live camera frame loop
│   └── scanner-worker.js          # Isolated single-threaded WASM/ONNX Web Worker (barcode, OCR, cover embed)
├── schemas/
│   ├── catalog.v1.schema.json     # JSON Schema (Draft 2020-12) for schemaVersion: 1 Hunt catalogs
│   └── collection.v1.schema.json  # JSON Schema (Draft 2020-12) for schemaVersion: 1 Owned Collection backups
├── docs/
│   ├── HANDOVER.md                # Project context & architectural rules
│   ├── METADATA.md                # Catalog & repository index specification
│   ├── AGENT_CATALOG_GUIDE.md     # Single-file AI / LLM agent guide for Google Sheets & JSON catalogs
│   ├── CLOUD_SYNC_ARCHITECTURE.md # Architecture design for Cloudflare Worker + D1 GitHub sync
│   ├── plans/                     # Architecture overview & phased design/implementation specs
│   ├── sample-catalog-sheet.csv   # Canonical 9-column, 1-release-per-row Google Sheet template
│   └── sample-catalog.json        # Sample schemaVersion: 1 catalog JSON template
├── scripts/
│   ├── build-scanner-assets.mjs   # Zero-dep builder for engine-shell.wasm, manifest.json & release tar.gz
│   ├── fetch-scanner-assets.mjs   # Pinned SHA-256 downloader/verifier for local dev & Actions Pages deploy
│   ├── smoke-live.mjs             # Live GitHub Pages + Cloudflare Worker HTTP/CORS/OAuth smoke tests
│   ├── e2e-browser.mjs            # Headless Chromium E2E entrypoint orchestrating scripts/e2e/*.mjs
│   └── e2e/                       # Modular E2E harness + Hunt, Collection/Sheets, Scanner, Pagination & PWA scenarios
├── worker/
│   ├── README.md                  # Worker API reference, deployment runbook, & Pages config
│   ├── wrangler.toml              # Cloudflare Worker config, limits, & public [vars]
│   ├── schema.sql                 # Cloudflare D1 SQLite schema (user_state, daily_usage, user_sync_state, owned_releases)
│   ├── index.mjs                  # ESM entrypoint re-exporting worker/index.js
│   ├── index.js                   # Worker request router & CommonJS facade
│   ├── lib/
│   │   ├── core.js                # Config, JWT crypto, CORS, D1 helpers, & quota circuit breaker
│   │   ├── validation.js          # Sync payload, huntAdditions, & Owned Collection validation/sanitization
│   │   └── google-sheets.js       # RS256 Service Account auth, Sheet tab discovery/creation & row formatters
│   └── routes/
│       ├── auth-state.js          # Zero-scope GitHub OAuth & /api/state GET/PUT handlers
│       ├── collection-sheets.js   # /api/collection*, /api/collection/sheet-sync(-v2) & /api/hunt/sheet-append
│       └── share.js               # Capability-JWT /api/share JSON/Markdown & /api/status handlers
└── test/
    ├── helpers/                   # Shared VM, scanner, full-stack SQLite & worker test harnesses
    ├── app-modules-unit.test.js   # Direct unit tests for modular frontend UI/bridge/cover-flow controllers
    ├── architecture-contracts.test.js # Contract checks for index.html↔sw.js parity, tokens, smoke & Worker modules
    ├── pwa-offline.test.js        # Unit & integration tests for manifest.webmanifest, sw.js & share_target
    ├── catalog-validation.test.js # Unit tests for validator, storage, cover resolver, & sync
    ├── tracks.test.js             # Unit tests for track schema, IndexedDB wrapper, resolver, & matcher
    ├── collection.test.js         # Unit tests for Owned Collection schema, CRUD, CSV/JSON I/O, sync, & cross-ref
    ├── scanner-core.test.js       # Unit tests for Stage 3a manifest, SHA-256 verification, Cache Storage, Worker & Wipe
    ├── scanner-barcode.test.js    # Unit tests for Phase 3b barcode decoders, cooldown, batch queue & ZXing worker
    ├── scanner-spine-ocr.test.js  # Unit tests for Stage 3b Tier 2 spine catalog OCR & ONNX worker decoding
    ├── scanner-cover.test.js      # Unit tests for Phase 3c MobileCLIP cover matcher, Google Lens fallback & v4 pack
    ├── catalog-core-integration.test.js              # Integration tests: HTML entrypoint, presets, filters, covers & lightbox
    ├── catalog-sync-sheets-integration.test.js       # Integration tests: GitHub cloud sync, Google Sheets & overlays
    ├── catalog-tracks-collection-integration.test.js # Integration tests: Track lists, Owned collection & pagination
    ├── catalog-edge-coverage-integration.test.js     # Integration tests: degraded VM boot & frontend error recovery sweeps
    ├── catalog-scanner-integration.test.js           # Integration tests: Phase 3a/3b/3c scanner UI & IDB callbacks
    ├── cloud-sync-hunt-system.test.js                # Full-stack system tests: Hunt sync, Sheets write-back, /api/share & covers
    ├── cloud-sync-collection-system.test.js          # Full-stack system tests: Owned sync, LWW, Owned Sheets & scanner isolation
    ├── worker-sync.test.js                           # Worker unit tests: OAuth, JWT, CORS, /api/state & rate limits
    ├── worker-sheets-share.test.js                   # Worker unit tests: /api/share, RS256 Sheets write-back & /api/collection*
    ├── worker-collection-sheets-edge.test.js         # Worker unit tests: branch sweeps, Hunt append & Owned 2nd-tab sync
    └── worker-integration.test.js                    # End-to-end HTTP + node:sqlite Worker integration tests
```

## Optional Cloud Sync (Cloudflare Worker + D1)

Optional per-user cloud sync is deployed live using the architecture in [`docs/CLOUD_SYNC_ARCHITECTURE.md`](./docs/CLOUD_SYNC_ARCHITECTURE.md), backed by the Cloudflare Worker + D1 instance at `https://cd-hunt-sync.tndo.workers.dev` *(Worker hostname intentionally kept stable during the Disk Crate rename; see [`docs/plans/OVERVIEW.md`](./docs/plans/OVERVIEW.md))* and wired via [`js/config.js`](./js/config.js) and [`js/sync.js`](./js/sync.js). Signing in uses zero-scope GitHub OAuth (`Sign in`), auto-discovers `<login>/cd-metadata/main/index.json` when no catalog is loaded, and syncs checklists plus compact custom-cover variants with debounced pushes and `visibilitychange`/`pagehide` `keepalive` flushes on mobile while keeping offline `localStorage` as the primary source of truth. See [`worker/README.md`](./worker/README.md) for endpoint details, zero-scope GitHub OAuth guarantees, D1 deployment steps, self-pausing free-tier limits, and Worker URL configuration.

## Using Your Own Metadata

1. **Curating via AI Assistants / Google Sheets:** Point any AI assistant (or configure a reusable custom assistant) at the single self-contained guide [`docs/AGENT_CATALOG_GUIDE.md`](./docs/AGENT_CATALOG_GUIDE.md) and start from the 9-column, 1-release-per-row template [`docs/sample-catalog-sheet.csv`](./docs/sample-catalog-sheet.csv) (or use the agent workspace skill [`.agents/skills/disk-crate-catalog/SKILL.md`](./.agents/skills/disk-crate-catalog/SKILL.md) + [`AGENTS.md`](./AGENTS.md)). For two-way Column A (`Got it?`) sync back to your Google Sheet, share your Sheet as **Editor** with `cd-hunt-sync@cd-hunt-sheets-0a54ba.iam.gserviceaccount.com` (also shown via **Copy Bot Email** inside the Catalog Loader). When sharing a public template Google Sheet with others, replacing `/edit` with `/copy?title=My+Disk+Crate+Checklist&userstoinvite=cd-hunt-sync@cd-hunt-sheets-0a54ba.iam.gserviceaccount.com` gives them a 1-click confirmation prompt that duplicates the sheet and invites the sync Service Account automatically.
2. **Creating JSON Catalogs (`schemaVersion: 1`):** Follow [`docs/METADATA.md`](./docs/METADATA.md) and [`schemas/catalog.v1.schema.json`](./schemas/catalog.v1.schema.json) (see [`docs/sample-catalog.json`](./docs/sample-catalog.json) as a template).
3. Open the app ([live site](https://dopingus-build.github.io/disk-crate/) or `index.html`), and load metadata via any of:
   - **Public Google Sheet URL:** `https://docs.google.com/spreadsheets/d/<id>/edit` (auto-converted to `/export?format=csv` by [`js/sheet-adapter.js`](./js/sheet-adapter.js) and cached locally for offline use)
   - **Direct File URL:** `https://github.com/<owner>/<repo>/blob/main/<catalog>.json` or `https://raw.githubusercontent.com/...`
   - **GitHub Metadata Repository URL:** `https://github.com/<owner>/<repo>` (or `.../tree/<branch>`) containing a root `index.json`
   - **Local JSON / CSV File:** Upload directly from your device via **Load Local JSON / CSV**
4. For URL-loaded catalogs, your active catalog URL is saved in `localStorage` (`cd_hunt_catalog_url_v1`), synced to `?catalog=`, and shareable via **Copy Share Link**. When signed in with GitHub, click **Agent Link** to copy a semi-private read-only `/api/share/<token>?format=markdown` link so AI / LLM agents can read your live checklist without GitHub credentials.

## Running Tests

Requires Node.js `22.8+` (uses built-in `node:test` and `node:sqlite`, zero npm dependencies):

```sh
# Core unit, integration, and full-stack system tests
node --test --experimental-test-coverage --test-coverage-exclude="test/**" --test-coverage-lines=95 --test-coverage-branches=95 --test-coverage-functions=95 test/*.test.js

# Live deployment HTTP/CORS/OAuth smoke checks (Pages + Worker)
node --test scripts/smoke-live.mjs
```

A headless Chromium browser E2E suite ([`scripts/e2e-browser.mjs`](./scripts/e2e-browser.mjs)) also runs in GitHub Actions via [`.github/workflows/e2e-browser.yml`](./.github/workflows/e2e-browser.yml) using an ephemeral Playwright install so the repository remains free of `package.json`/`node_modules`.
