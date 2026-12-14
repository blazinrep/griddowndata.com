// Manifest of every file in the OS Pack bundle. Each entry becomes one
// presigned download link on the thank-you page and in the confirmation
// email — splitting the ~59GB map-free bundle into separate files (instead of one
// giant zip) means a dropped connection only costs the customer one
// re-download, not the whole thing over again.
//
// This reflects the REAL, verified contents of GRIDDOWN_DRIVE as of
// 2026-08-03 (surveyed directly from the source SD card — see
// 01_Kiwix_Offline_Wikis/ and 03_Offline_Maps/ for the raw files).
//
// Two of these rows are pre-zipped bundles Chad needs to create locally
// before uploading (see the rclone/zip instructions given alongside this
// file) — everything else uploads as-is, 1:1 with its filename on the drive.
//
// Phase 3 candidate (Dec 13 2026): map-free national edition. Offline-Maps-USA.zip
// and bundled Kiwix macOS installer REMOVED from sale manifest (objects preserved
// in R2, not deleted). Buyers install Kiwix reader free from official sources;
// offline maps are not included — see dashboard map-acquisition instructions.
// Dashboard sizeHint assumes rebuilt zip with Blueprint Ed 1.1 (~2.0 MB);
// verify against final rebuilt zip before activation.
// TODO (Chad): confirm the `key` values below match where you actually
// upload each object in the R2 bucket (R2_BUCKET_NAME). `key` is the exact
// object path in the bucket; `filename` is what the browser saves it as;
// `label` and `sizeHint` are just display text on the download page/email.
export const OS_PACK_FILES = [
  {
    key: 'os-pack/GridDownData-Core-Dashboard.zip',
    filename: 'GridDownData-Core-Dashboard.zip',
    label: 'Emergency OS Dashboard, guides, checklists & vault app',
    sizeHint: '~2.0 MB',
  },
  {
    key: 'os-pack/wikipedia_en_medicine_maxi_2026-04.zim',
    filename: 'wikipedia_en_medicine_maxi_2026-04.zim',
    label: 'WikiMed — offline medical encyclopedia (ZIM)',
    sizeHint: '2.1 GB',
  },
  {
    key: 'os-pack/www.ready.gov_en_2024-12.zim',
    filename: 'www.ready.gov_en_2024-12.zim',
    label: 'Ready.gov — official emergency guidance (ZIM)',
    sizeHint: '2.3 GB',
  },
  {
    key: 'os-pack/wikibooks_en_all_maxi_2026-04.zim',
    filename: 'wikibooks_en_all_maxi_2026-04.zim',
    label: 'Wikibooks — full how-to library (ZIM)',
    sizeHint: '5.8 GB',
  },
  {
    key: 'os-pack/wikipedia_en_all_nopic_2026-06.zim',
    filename: 'wikipedia_en_all_nopic_2026-06.zim',
    label: 'Full Wikipedia, text only (ZIM, largest single file)',
    sizeHint: '49.1 GB',
  },
];
