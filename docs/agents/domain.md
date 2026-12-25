# Domain docs

How the engineering skills use this repo's domain documentation.

## Read these before exploring

- **`CONTEXT.md`** at the repo root is the domain glossary. It uses the legacy name; skills that refer to `GLOSSARY.md` mean this file.
- **`docs/adr/`**: read the ADRs for the area you're about to change.
- **`docs/specs/`**: feature specs (see `issue-tracker.md`).

## Use the glossary's vocabulary

When you name a domain concept, use the term defined in `CONTEXT.md`, and avoid the synonyms it lists. If a concept you need isn't in the glossary, either you are inventing language the project doesn't use or there is a real gap; note it for `/domain-modeling`.

## Flag ADR conflicts

If your output contradicts an existing ADR, say so explicitly rather than silently overriding it:

> _Contradicts ADR-0010 (story ownership), but worth reopening because…_
