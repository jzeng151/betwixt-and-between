# Issue tracker: local Markdown (`docs/specs/`)

Specs and tickets for this repo are committed Markdown files under `docs/specs/`, next to the ADRs in `docs/adr/`. GitHub Issues is not used for planning.

## Conventions

- Each feature gets one directory, `docs/specs/<NN>-<feature-slug>/`. `NN` is the build order.
- The spec is `docs/specs/<NN>-<feature-slug>/spec.md`.
- Implementation tickets are one file each, at `docs/specs/<NN>-<feature-slug>/issues/<NN>-<slug>.md`, numbered from `01`. Do not combine tickets into one file.
- Triage state is a `Status:` line near the top of each spec or issue file. `triage-labels.md` lists the allowed values.
- Comments and review notes go at the bottom of the file, under a `## Comments` heading.

## When a skill says "publish to the issue tracker"

Create the file under `docs/specs/<NN>-<feature-slug>/`, creating the directory if needed.

## When a skill says "fetch the relevant ticket"

Read the file at the given path. The user will normally give the path or the number.

## Wayfinding operations

Used by `/wayfinder`.

- **Map:** `docs/specs/<effort>/map.md`
- **Child ticket:** `docs/specs/<effort>/issues/NN-<slug>.md`, with `Type:` and `Status:` lines
- **Blocking:** a `Blocked by: NN, NN` line near the top of the ticket
- **Resolve:** add the answer under a `## Answer` heading, set `Status: resolved`, and link to it from `map.md`
