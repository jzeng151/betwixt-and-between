import { readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

// Both workflows read the same matrix. The weights never decide which files exist.
export const shardCount = 4;
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const shards = Array.from({ length: shardCount }, (_, i) => i + 1);
  console.log(`shards=${JSON.stringify(shards)}`);
}

// Assign the longest specs first so a slow file gets fewer neighbours. Stable
// path order breaks ties the same way on every runner, regardless of locale.
export function partition(files, count, weights = durations) {
  const shards = Array.from({ length: count }, () => ({ files: [], ms: 0 }));
  const weight = file => weights[file] ?? 10_000;
  for (const file of [...files].sort().sort((a, b) => weight(b) - weight(a))) {
    const lightest = shards.reduce((a, b) => a.ms <= b.ms ? a : b);
    lightest.files.push(file);
    lightest.ms += weight(file);
  }
  return shards;
}

export function ignoreForShard(shard) {
  if (!shard) return [];
  const dir = join(import.meta.dirname, '..', 'tests', 'e2e');
  const files = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && /\.(spec|test)\./i.test(entry.name))
    .map(entry => relative(dir, join(entry.parentPath, entry.name)).split(sep).join('/'));
  const selected = partition(files, shardCount)[Number(shard) - 1];
  if (!selected?.files.length) throw new Error(`Invalid or empty E2E shard: ${shard}`);
  // Playwright still owns discovery. Match whole absolute paths, not substrings or globs.
  return files.filter(file => !selected.files.includes(file))
    .map(file => new RegExp(`^${RegExp.escape(join(dir, file))}$`));
}

// Relative costs in ms from one full Firefox run. Refresh from a passing run:
// PLAYWRIGHT_JSON_OUTPUT_FILE=results.json npm run test:e2e -- --reporter=json
// Replace this table with the sum of test result durations per top-level suite.file,
// including nested suites. Keep paths relative to tests/e2e, with forward slashes.
const durations = {
  "account-sign-out.spec.ts": 31903,
  "api.spec.ts": 1972,
  "audit-usability.spec.ts": 5803,
  "character-layout.spec.ts": 16597,
  "command-palette.spec.ts": 26201,
  "document-titles.spec.ts": 11890,
  "edit-in-place-recolor.spec.ts": 6513,
  "entity-fields-a11y.spec.ts": 15228,
  "eventchain-jump-to-cause.spec.ts": 3312,
  "features.spec.ts": 47715,
  "first-character-draft.spec.ts": 24307,
  "graph-toggle-persistence.spec.ts": 4374,
  "inline-location-create.spec.ts": 9357,
  "landing.spec.ts": 20190,
  "login.spec.ts": 5500,
  "notes-autosave.spec.ts": 2987,
  "playhead-scrubber.spec.ts": 8493,
  "profile-switcher.spec.ts": 5358,
  "settings-colors.spec.ts": 3792,
  "settings-creation-retry.spec.ts": 7552,
  "settings-recolor-reaches-map.spec.ts": 4498,
  "settings-save-retry.spec.ts": 7128,
  "snapshot-anchor.spec.ts": 3326,
  "stories.spec.ts": 37645,
  "story-desk.spec.ts": 27114,
  "story-export.spec.ts": 2910,
  "story-flow.spec.ts": 9731,
  "story-graph-delete-modal.spec.ts": 3002,
  "story-retries.spec.ts": 6713,
  "story-switcher.spec.ts": 214399,
  "target-size.spec.ts": 19782,
  "v2-act-delete-reparent.spec.ts": 8008,
  "v2-act-editor.spec.ts": 10463,
  "v2-act-insert.spec.ts": 10334,
  "v2-act-reorder-playhead.spec.ts": 2769,
  "v2-act-reorder.spec.ts": 10374,
  "v2-act-routing.spec.ts": 10406,
  "v2-bar-split.spec.ts": 7818,
  "v2-bar-translate.spec.ts": 7907,
  "v2-editor-popout.spec.ts": 7619,
  "v2-event-editor.spec.ts": 5295,
  "v2-qol-features.spec.ts": 23539,
  "v2-scene-cross-act-move.spec.ts": 17139,
  "v2-scene-editor.spec.ts": 8071,
  "v2-scene-rename.spec.ts": 5611,
  "v2-scene-reorder-within-act.spec.ts": 5415,
  "v2-story-player.spec.ts": 17336,
  "v2-timeline-acts.spec.ts": 35995,
  "v2-timeline-create.spec.ts": 11061,
  "v2-timeline-palette.spec.ts": 8105,
  "v2-timeline-resize.spec.ts": 16800,
  "whiteboard-entity-menu.spec.ts": 23866,
  "whiteboard-imports.spec.ts": 14199,
  "whiteboard-map-menu.spec.ts": 11764,
  "whiteboard-note-menu.spec.ts": 27654,
  "whiteboard-selection.spec.ts": 47274,
  "whiteboard.spec.ts": 30119,
  "window-defaults.spec.ts": 7996,
  "window-manager.spec.ts": 26445,
  "window-snapping.spec.ts": 16336,
  "workspace-reflow.spec.ts": 14242,
  "workspace-resume.spec.ts": 18125,
  "world-map-art-layers.spec.ts": 9667,
  "world-map-asset-drag-drop.spec.ts": 13388,
  "world-map-brush-qa.spec.ts": 21540,
  "world-map-brush.spec.ts": 9240,
  "world-map-faction-edit.spec.ts": 7408,
  "world-map-freeform-brush.spec.ts": 12652,
  "world-map-grid-settings.spec.ts": 47010,
  "world-map-layer-toggle.spec.ts": 4071,
  "world-map-loading-overlay.spec.ts": 14825,
  "world-map-move.spec.ts": 7168,
  "world-map-polygon-snap.spec.ts": 8043,
  "world-map-spotlight-cycling.spec.ts": 29995,
  "world-map-spotlight-ease.spec.ts": 26926,
  "world-map-spotlight-nav-regression.spec.ts": 5859,
  "world-map-style-editor.spec.ts": 10349,
  "world-map-terrain-beats.spec.ts": 6074,
  "world-map-window-resize.spec.ts": 3912
};
