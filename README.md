# Betwixt and Between

A visual worldbuilding OS for fiction writers. Manage characters, locations, events, acts, scenes, and notes in a floating-window desktop interface — where every entity is hyperlinked to every other.

Click a character in the Story Graph and their wiki page opens. Click a location in the Timeline and the World Map zooms to it. There are no dead ends.

**Who it's for:** Writers whose mental model is relational, not linear — fantasy and sci-fi worldbuilders, tabletop RPG designers, anyone who finds Scrivener's outlines hostile to how they actually think.

## Features

Entity body fields accept Markdown in edit mode and render it in view mode. Code spans and fenced blocks keep their contents literal. Raw HTML is displayed as text. Only absolute HTTP, HTTPS, and mailto links are clickable; Markdown images appear as links rather than loading remote images. The standalone Notes editor remains plain text.

Link to entries with `[[Name]]`, or set a display label with `[[Name|the captain]]`. **Copy Wiki link** on an entry copies `[[#id]]`, which identifies that entry even after a rename or when names are duplicated. ID links can also use labels: `[[#id|the captain]]`. Links resolve within the current story. Exact full names take precedence over name aliases (for example, an entry named `North|South`); use an ID link to disambiguate. In Markdown tables, escape the separator as `\|`.

Use **Grid** in the World Map toolbar to set square or hex layout, cell counts, and distance per cell. Changes apply when you save. Grid visibility stays in **Layers**; terrain history protects painted cells from incompatible layout changes.

| Feature | What it does |
|---|---|
| **Story Graph** | Visual relationship map — characters, locations, events as nodes with typed edges (`allied_with`, `rivals`, `appears_in`, `caused_by`, etc.). |
| **Wiki** | Markdown bodies with headings, emphasis, lists, tables, quotes, and code. `[[Entity]]` mentions remain clickable in view mode. |
| **Timeline** | Acts, scenes, and events on a scrollable timeline. Expand rows to see nested detail. |
| **World Map** | Paint terrain freehand, stack art on layers (blend mode + opacity), scatter object stamps, and let terrain change as the story plays. Polygon regions and placed characters/events sit on a zoomable canvas. |
| **Window manager** | Every entity opens in its own floating window. Drag a titlebar to an edge or corner to snap into halves or quarters, or use Arrange window in the titlebar. Drag away to restore the previous size. Taskbar groups open windows. |
| **Command palette** | Press Ctrl/Cmd+K or choose Search in the taskbar. Find current-story entities by name and type, search notebook titles, or open an app. Arrow keys select; Enter opens; Escape returns to your work. |
| **Whiteboard** | Named boards per story with sticky notes, text, shapes, pen strokes, images, and live entity/map/graph cards. Shift-click or box-select to move, align, duplicate, or lock a group. Labeled connectors follow their endpoints. Search and bulk-add story items, use context menus, or run board actions through Ctrl/Cmd+K. Right-click an entity in Characters, Timeline, Wiki, Notes, graph windows, or map markers and linked regions to send it to an existing or new board. Entity lists and links also support Shift+F10 or the Menu key. Send whole maps or the current filtered graph from their toolbar or menu. Graph snapshots stay frozen; editable diagrams keep live entity names and copied connectors. Changes autosave with undo and draft recovery. |
| **Stories** | Settings → Stories creates, renames, and switches isolated stories. Other tabs keep their current story; each story has its own appearance profiles and saved presets. |
| **Story export** | Settings → Export downloads all this account's saved stories and preferences as JSON. |

Format version 2 exports include stories, entities, aliases, relationships, timeline intervals, graph positions, maps, placements, map anchors and event history, factions, map-layer preferences, profiles, appearance presets, and whiteboards. Uploaded and external images remain URLs; the file does not contain those image files, unsaved drafts, or sign-in credentials. Import is not yet supported. The current download limit is 16 MiB of table data and 10,000 rows per table; larger exports fail explicitly instead of producing a partial file.

## Running locally

**Prerequisites:** Node.js 24+, npm, and a Postgres connection — either a Neon dev branch (recommended) or local Postgres via Docker (`postgres:17-alpine`).

```sh
npm install
cp .env.example .env       # configure database and auth before continuing (see below)
npm run db:migrate
npm run dev
```

Open [http://localhost:5173](http://localhost:5173).

### Environment and sign-in

```
# Neon dev branch (recommended)
DATABASE_URL=postgres://user:pass@ep-xxxxx.region.aws.neon.tech/dbname
```

Set `DATABASE_URL` in `.env`, replace the `BETTER_AUTH_SECRET` placeholder with the output of `openssl rand -base64 32`, and keep `BETTER_AUTH_URL=http://localhost:5173` for the default dev server. Database and auth settings are required before the app can serve requests.

For local sign-in, submit your email at `/auth/login` and open the magic link printed in the dev-server terminal. Google OAuth is optional.

For Cloudflare local runtime emulation, copy `.dev.vars.example` to `.dev.vars`, configure its database and auth values, then run `npm run cf:preview`. Set `BETTER_AUTH_URL` to the URL Wrangler serves (default `http://localhost:8787`). This uses a production build: magic-link sign-in requires the Resend settings described in [DEPLOY.md](DEPLOY.md#magic-link-email-production-gate). Runtime environment precedence is implemented in [src/hooks.server.ts](src/hooks.server.ts).

### Database commands

```sh
npm run db:push       # apply schema changes directly (dev shortcut)
npm run db:generate   # generate a new migration from schema changes
npm run db:migrate    # apply all pending migrations
npm run db:studio     # open Drizzle Studio to browse the database
```

Use migrations for production and for migration-owned triggers or data transforms. Schema push creates the schema only; the app provisions a missing original story on first access.

The schema is generated by Drizzle from `src/lib/server/db/schema.ts`. `bump_updated_at()` BEFORE UPDATE trigger keeps `updated_at` fresh — application code does not set this column. See [CLAUDE.md → Conventions](CLAUDE.md#conventions).

### Tests + build

```sh
npm test              # Vitest unit + integration (in-process PGlite)
npm run test:e2e      # Playwright against production preview (workers: 1; CI splits it into 4 shards)
npm run check         # svelte-check type pass
npm run build         # production build
npm run preview       # serve build on :4173
npm run cf:preview    # build and serve through Wrangler
```

Playwright browsers need a one-time install: `npx playwright install firefox`.

For a focused run, use `npm run test:e2e -- character-layout.spec.ts`. Local reruns reuse the last E2E build when the app inputs and built files still match. Editing only a spec or touching unchanged source files doesn't require a rebuild. Dotenv and credential files are tracked by metadata only. Every run still starts a fresh preview and test database. CI always rebuilds; set `BETWIXT_E2E_REBUILD=1` to force a local rebuild. Only E2E builds skip Vite's compressed-size report.

Vitest runs migrations once per integration run and shares a temporary database image across workers. The first `createTestDb()` in a test file restores that image; later tests get the same Postgres, emptied, or a new one if a test failed or changed the schema. A test's database refuses queries once the test ends. Vitest uses at most 8 workers; pass `--maxWorkers` to change that. Watch reruns refresh the image if migration SQL changes. Unit-only runs build an image in memory only if needed. Databases created in a regular test or `beforeEach` close automatically. Close suite-scoped and concurrent fixtures explicitly.

## Engineering docs

- [CLAUDE.md](CLAUDE.md) — project conventions, doc index, maintenance protocol.
- [src/hooks.server.ts](src/hooks.server.ts) — request lifecycle, authentication, and runtime environment.
- Run `npm run docs:all` to generate local schema, API, and relationship references at `docs/schema.md`, `docs/api.md`, and `docs/edges.md`. These outputs are gitignored; the [generators](scripts/docs/) are tracked.
- [docs/adr/](docs/adr/) — architecture decisions.
- [DEPLOY.md](DEPLOY.md) — operator runbook.
