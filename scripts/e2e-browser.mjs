import { startE2eEnvironment } from './e2e/harness.mjs';
import { runHuntAndSyncE2e } from './e2e/hunt-and-sync.mjs';
import { runCollectionAndSheetsE2e } from './e2e/collection-and-sheets.mjs';
import { runScannerE2e } from './e2e/scanner-e2e.mjs';
import { runPaginationE2e } from './e2e/pagination-e2e.mjs';
import { runPwaE2e } from './e2e/pwa-e2e.mjs';

async function main() {
  const env = await startE2eEnvironment();
  try {
    await runHuntAndSyncE2e(env);
    await runCollectionAndSheetsE2e(env);
    await runScannerE2e(env);
    await runPaginationE2e(env);
    await runPwaE2e(env);
    console.log('✓ Browser E2E checks passed (desktop + 375px mobile Hunt, Collection, Pagination, PWA Offline Shell & Share Target, & Phase 3a/3b/3c Opt-In Barcode Scanner + Spine CatNo OCR + MobileCLIP Front-Cover Matcher + Google Lens Fallback + Batch Tray, OAuth, multi-device SQLite sync, Cache Storage + Web Worker + captureStream + Wipe isolation)');
  } finally {
    await env.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
