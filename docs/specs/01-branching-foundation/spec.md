# Branching foundation: two histories, one world

Status: draft

**First milestone:** Give one Event two possible Outcomes. Follow each in a different Branch, scrub two Story Graphs together, then reopen the Story and see the same differences. The first kind of Change is a Relationship changing state.

## Problem Statement

A writer wants to explore what happens if the king escapes instead of surrendering. Today they can describe an alternative in a Note or edit the existing story. Neither lets them watch the same two people become rivals in one history and remain allies in another. Copying the Story would also separate the people and the past they share.

The writer needs to try the alternative without losing the original, see exactly when the histories diverge, and trust that editing one future will not rewrite the other.

## Solution

### The Siege of Wellspring

The prince and the general are allies. The writer creates **The Siege of Wellspring** and chooses the moment the siege ends as the point when its Outcome takes effect. Both characters are visible throughout the comparison.

1. In the Event editor, save two possibilities: **The king surrenders** and **The king escapes**. For surrender, add the Effect “The prince and the general become rivals.” Escape leaves their alliance unchanged. Saving either possibility alone changes nothing in the world.
2. Choose surrender in **Origin**. This resolves the Event in the current Branch. It does not create a second Branch.
3. Select **Explore another outcome** and choose escape. Name the new Branch **Escape**. The split occurs at the siege's resolution, even if the writer is looking at a later moment. The original surrender remains intact.
4. Open two Story Graph windows. Pin one to Origin and the other to Escape. Both show the same characters and follow one playhead. Scrub forward, rewind, then go forward again.
5. Save and reopen the Story in a fresh tab. Select the same Branches and repeat the comparison without relying on the old windows.

| Moment inspected | Origin: surrender | Escape |
|---|---|---|
| Before the siege | Allies | Allies |
| During the siege, before its resolution | Allies | Allies |
| Exactly when the Outcome takes effect | Rivals | Allies |
| Later, before any further Change to this bond | Rivals | Allies |
| Rewind to before the split | Allies | Allies |
| Reopen and scrub past the split again | Rivals | Allies |

**The decisive check:** Escape must still show the alliance when its Outcome has *no* Relationship Effect. The writer should not have to add a second, compensating “become allies” Change to undo something that never happened there.

Wellspring is an example the writer can create through the ordinary editors, not a special mode, a required seed, or a limit of two Branches.

## User Stories

1. As a writer, I want to save possible Outcomes while I am undecided, so that brainstorming does not change my Story.
2. As a writer, I want to specify which bond changes and when, so that the app does not have to infer my intent from prose.
3. As a writer, I want to distinguish an Effect of the siege from an Effect of surrender, so that the two histories can share some Changes and differ on others.
4. As a writer, I want to choose the first Outcome in place and explore an alternative safely, so that I do not overwrite a history I still need.
5. As a writer, I want to start a Branch during a quiet interval, so that I can discover the reason for the split later.
6. As a writer, I want to branch again from a history I am exploring, so that I can ask a second “what if?” without starting over.
7. As a writer, I want corrections to the shared past to carry through, so that I only fix a shared fact once.
8. As a writer, I want to revise a possible Outcome without changing existing uses, so that I can experiment without rewriting finished work.
9. As a writer, I want to inspect the cause of a Relationship change, so that I can explain why two graphs differ.
10. As a writer, I want each graph to name its Branch and show the state of the bond in words, so that I can compare histories without relying on color or window position.
11. As a writer, I want to undo the passage of time by scrubbing backward, so that I can check the moment before a Change without editing anything.
12. As a writer, I want to return to either saved history after closing the app, so that trying a Branch never depends on keeping a tab open.

## Implementation Decisions

These are behavioral requirements for the proposed milestone. The architecture below describes how to preserve them, not a finalized database schema. The [Story glossary](../../../CONTEXT.md) defines the existing terms. **Outcome** here means an identifiable possible resolution of an Event, distinct from the existing success/failure rating.

### What the writer saves

| Concept | Meaning in this milestone |
|---|---|
| Story | Owns the Branches, Events, characters, Relationships and saved possibilities. A fork never creates another Story or duplicates the cast. |
| Origin and Canon | Origin is the Story's single starting Branch. Canon is a separate designation. Creating, viewing or editing a Branch never moves Canon. |
| Branch | Has a stable identity, a name, and, except for Origin, one parent and a split moment. Parentage cannot form a cycle. |
| Outcome | Belongs to one Event and has a name, optional description and optional Effects. A saved revision is distinct from a Branch choosing that revision. An Event can be unresolved or have one selected Outcome in a given history. |
| Relationship | A particular bond between two entities. Its identity survives a state change. The same pair can have other bonds that this Change does not touch. |
| Change and Effect | A Change sets a Relationship's state from a moment onward. It may stand alone. When authored on an Event or Outcome, it is an Effect with that source recorded. |

### Authoring and resolving an Event

- Keep the existing Event rating and Scene rating intact. A rating such as “Yes, but” is not a named possibility and must not create a Branch. Existing Events need no setup to continue working.
- Let the writer select an existing bond, state and effective moment. Support at least the existing symmetric ally and rival meanings for character pairs. Reversing the displayed pair does not create a different bond. Never infer that all Relationships between the pair are one bond.
- The first selection applies in the working Branch. For an already resolved Event, default to a new Branch. **Replace Outcome in Current Branch** is a separate, explicit action that identifies the affected Branch before saving. Canceling either action makes no changes.
- Keep the Event's shared Effects when switching Outcomes. Remove the old selection's Effects from the new history and apply only the replacement's Effects. Preserve unrelated Changes. If the Event itself does not occur in a Branch, neither set applies there. A Branch can override a shared Effect without editing its source elsewhere.
- When a cause disappears, mark directly dependent Changes inactive and list them for review rather than deleting them. A separate later Event linked only by “caused by” stays active with a missing-cause warning. Its presence alone does not reactivate the missing cause. Allow the writer to restore a Change with a new cause or explicitly keep it without one.
- Revising a saved Outcome creates a version available for future selections. A Branch already using the old version keeps it. Show the difference in Effects before the writer explicitly adopts a revision in that Branch. Never silently substitute the latest version on reload.

### Shared past, independent futures

Let **S** be the split moment in story time, not the time at which the writer clicked Save.

| Writer action | Expected behavior |
|---|---|
| Start a Branch at S | Share history strictly before S. Begin with the parent's then-existing future from S onward, applying any alternative selection at S in the child only. |
| Later correct a fact effective before S | Resolve the correction through the shared past. Carry its resulting state forward until a later applicable Change supersedes it. |
| Later add, change or remove a fact in the parent effective at or after S | Leave the child's inherited future untouched, even if the child has not edited that fact. |
| Change a fact in the child at or after S | Leave the parent and siblings untouched. Apply the same rule at every subsequent split. |
| Scrub an existing Branch to before S | Show the shared past. Scrubbing is not permission to write a child-only fact into that past. |

Preserve the parent's **authored future as it stood at creation**, not a frozen copy of every character's state. A correction to the shared alliance can then flow into Escape without importing later edits to Origin. A live parent lookup for all times would leak those later edits; copying the entire Story would lose shared corrections. Store differences and retain a stable reference to the inherited future, including the Outcome versions it used.

**A second fork without an Event:** In Escape, place the playhead on a quiet afternoon after the siege. Choose **Branch here** on the Timeline and name the child **Betrayal**. Nothing changes just because a Branch now exists. Later, record a falling-out in Betrayal. At that moment Origin shows rivals because of surrender, Escape still shows allies, and Betrayal shows rivals because of the falling-out. The two rivalries look alike, but inspecting their causes must tell different stories.

### Time and comparison

- A split can occur between Scenes without an Event. A Change applies at its effective moment, not one step later. The previous state ends just before that moment; the new state lasts until the next applicable Change to that bond. An interval without Scenes does not erase the world.
- Use one story-time coordinate for both graphs. Scene order and the number of Scenes are not the identity of a split. Inserting a Scene into an Act must not move an existing fork or change the order of saved Relationship Changes. The existing fractional Scene positions are useful for display, but are recalculated when Scene counts change.
- A Story-scoped Branch picker lists saved Branches with their parent and split moment. Selecting one changes the tab's working Branch, not Canon. A writer can find and reopen a named child without replaying its ancestry.
- Each Story Graph follows the working Branch unless pinned to another. A Branch pin chooses history, not graph layout or always-on-top behavior. A pinned graph does not redirect edits in another window. Keep the Branch name visible and expose the active Relationship state and its source in accessible text.
- Resolve one Branch before applying graph filters, visibility and existing Reveal rules. An inactive Outcome is not a dimmed, hidden or future Relationship in that Branch. Do not leak it through the legend, counts, accessible labels or graph actions. A comparison window must never render another Branch's cached result under its own name.

### One source of truth

Use one story-state module to answer **“Which state does this Relationship have in this Branch at this moment, and why?”** Give it the authorized Story history, Branch and moment. Return the applicable state or absence, the effective moment and the originating Change, Event or Outcome revision where known. Apply the same rules for direct jumps, forward scrubbing, rewind and reopening. Reading history never writes it.

The app already supports multiple Story Graph windows, a shared playhead and time-bounded Relationships. The windows currently read one Story-wide Relationship collection. Keep common data shared, but resolve each window's view separately. Do not swap a single global collection as windows gain focus. Keep the calculation independent of Svelte, network requests and database access so tests and both windows can use the same interface.

### Persistence and safeguards

- Follow [ADR 0010](../../adr/0010-story-ownership.md): verify account ownership of the Story on the server, then verify the Branch, parent, Event, Outcome revision, Relationship and endpoints against that Story and intended history. An Outcome from a different Event is invalid even within the same Story. Reject invalid references before writing; never fall back to Origin on an invalid Branch ID.
- Save the fork, its inherited revision and alternative selection atomically. A failed save leaves the original intact and the draft recoverable. A retry after a lost response must not create two Branches. Detect stale edits rather than silently overwriting newer work. Keep the target Story and Branch attached to in-flight reads and writes, even if focus changes. Follow the existing [retry](../../adr/0011-settings-creation-retries.md) and [pending-save](../../adr/0007-save-before-sign-out.md) precedents.
- Store authored history on the server. Window pins belong to the tab's Story-scoped layout under [ADR 0008](../../adr/0008-tab-window-restoration.md). A fresh tab can reconstruct the comparison without that layout. An unavailable pin must be visible as unavailable, not silently retargeted.
- Preserve existing Story IDs, entity references, timed and timeless Relationships, direction, labels, bounds and Reveal behavior when presenting an existing Story as Origin. Do not overwrite a shared Relationship row to express a Branch-local state. Existing edit and delete paths must not silently destroy facts referenced by another history.
- Include saved Branch data and referenced versions in the account's consistent, ownership-scoped [saved Story export](../../adr/0009-saved-story-export.md). Preserve the meaning of prior downloads and the existing all-or-error limits. No import workflow is implied.

## Acceptance Criteria

The following checks describe the proposed feature, not tests already passing. The last column identifies where each behavior should be verified.

| ID | Given | When | Then | Check |
|---|---|---|---|---|
| AC-01 | An existing Story with timed and timeless bonds, a Reveal and an Event rating | The writer opens it with branching available | It has one Origin; prior values, visibility and timing are unchanged. No Outcome is invented. | Save, browser |
| AC-02 | The prince and general are allies | The writer saves both possibilities without selecting either | Neither graph state nor Branch count changes. Both possibilities can be reopened. | Rules, save |
| AC-03 | The siege is unresolved | The writer selects surrender | Origin alone records the selection. The bond changes exactly at resolution. | Rules, browser |
| AC-04 | Surrender is selected and the playhead is later | The writer explores escape | One child starts at resolution. The entire Wellspring comparison table holds, including rewind. Canon is unchanged. | Rules, browser |
| AC-05 | A shared Event Effect, a surrender-only Effect and an unrelated bond | The writer switches to escape | Only the surrender-specific Effect drops out. The shared Effect and unrelated bond remain. | Rules |
| AC-06 | The siege has Effects and a later council meeting linked by cause alone | The siege is excluded from one Branch | Its Effects become inactive and reviewable there. The meeting stays active and flagged. Restoring one Change does not restore the others. | Rules, save |
| AC-07 | A quiet interval in Escape | The writer creates Betrayal there without an Event and later records the falling-out | The child initially matches Escape. Only Betrayal changes. Origin and Betrayal show different causes for the same rivalry state. | Rules, save, browser |
| AC-08 | A child has inherited a future Event | The parent corrects a pre-split fact, then edits that Event and adds a post-split Change | The correction is shared. The child retains the original future Event and does not gain the new Change. | Rules, save |
| AC-09 | Two Branches use the same saved Outcome revision | The writer revises it and explicitly adopts the update in just one Branch | Neither changes before adoption. Only the selected Branch changes afterward, including after reload. | Rules, save |
| AC-10 | An already resolved Event | The writer cancels replacement, then explicitly replaces it in the working Branch at a local moment | Cancel does nothing. Replacement creates no Branch and changes no sibling. | Save, browser |
| AC-11 | Two graphs pinned to different Branches | The writer changes focus, scrubs backward and forward, then unpins one graph | Both follow the same moment. Only the unpinned graph follows a working Branch switch. No inactive alternative appears as an active bond. | Browser |
| AC-12 | Both histories have been saved | The writer opens a fresh tab without the prior layout and repeats the comparison | Both histories and their selections still exist. The original and alternative give the expected answers independently. | Save, browser |
| AC-13 | A fork and Relationship Change exist | A Scene is inserted before them without changing world time | Their moments and the result at each inspected moment remain unchanged. | Rules, save |
| AC-14 | A save fails or its successful response is lost | The writer retries the same operation | No partial history is visible. The draft can be retried and exactly one complete alternative exists after success. | Save, browser |
| AC-15 | Two tabs edit the same history or a graph switches Branch while loading | A stale save or late response arrives | The newer save survives. The stale writer sees a conflict; the switched graph never shows the wrong history. | Save, browser |
| AC-16 | A request mixes accounts, Stories, invalid ancestry or an Outcome from another Event | The request tries to read or modify the history | No foreign data is returned, no cycle is created and neither Story is modified. | Save |
| AC-17 | An account owns a Story with nested Branches and an older selected revision | The writer exports saved data | The export includes the owned histories and referenced revisions, excludes other accounts and never silently truncates. | Save |

## Testing Decisions

- **Rules — Vitest.** Test the public story-state calculation with small histories. Use the Wellspring table as expected results, including exact split boundaries, out-of-order queries and a child of a child. Repeat each query after visiting the other Branch. Follow the existing playhead, edge visibility and graph scope tests; assert answers rather than a particular storage layout.
- **Save — integration tests with PGlite.** Exercise authenticated handlers and reload persisted data through normal reads. Extend the patterns used for temporal Relationships, Story isolation, stale saves and export. Include a failed transaction, a committed request with a lost response, and two Stories owned by the same account as well as a different account.
- **Browser — Playwright.** Author the alternatives through the Event editor, use the existing multi-window workspace and scrub with the real Timeline. Assert the visible and accessible state of the same bond in each named window, not just different headings or colors. Repeat in a fresh tab, then edit one future and verify the other again. Cover keyboard operation and delayed responses. Reuse the Story switching, workspace restoration and playhead test patterns.

## Out of Scope

This first comparison does not require character traits or kind transformations, Branch-specific geography or map history, different Act and Scene structures per Branch, a Wiki comparison view, new reader perspectives, or a complete conversion of every legacy Relationship type.

Also deferred: calendar and relative scheduling tools, automated playback through Changes, pause-before-fork and isolation controls, temporary playback previews, independent playheads, fixed Events or Outcomes, moving Canon, merging histories and AI suggestions. Manual linked scrubbing and persisted nested Branches are **in scope**. Deferral does not make the wider design a non-goal.

## Further Notes

### Proposed defaults for review

These choices keep the first comparison small. They are proposals, not additional decisions from the interview.

- **Scope of writing:** use the working Branch's Event editor for Outcome selection. A graph pinned elsewhere is a comparison view; offer an explicit switch before editing that history. Other tools must not present a combined set of Branches as current truth.
- **Conflicting Changes:** for one bond at the same moment, prefer an explicit Branch override, then the selected Outcome's Effect, then the shared Event Effect. Reject conflicting values at the same priority with a clear choice to resolve them. Never let row order decide. Independent bonds remain independent.
- **Shared edits:** before a child’s split, identify the owning history and require an explicit shared correction or a new earlier fork. Do not silently move an existing split. Defer moving a fact across a split if the app cannot preserve both histories safely.
- **Comparison time:** require an explicit playhead position for the side-by-side check. Keep the existing idle overview for unbranched Stories; never interpret an idle playhead as permission to combine alternatives.

The draft leaves physical storage, migration sequencing and transport details open. Any eventual architecture decision must preserve the behavior above. This document does not authorize implementation.
