# 0018 — Graph layouts outlive their windows

A writer can close a graph and return to the same arrangement on another device. The Story Graph reads the story’s existing card positions. A new Focused Graph uses `fg-` plus the sorted, distinct opening entry IDs joined by commas in place of a window ID. For keys over 200 characters, use `fg-` plus the hex SHA-256 digest of the UTF-8 key. Editing the focal set does not change this identity. Restored windows without a key keep their old per-window lifetime.

Loading never writes. Separate saved cards less than half a card apart on both axes, giving pins priority. Include those corrections with the next explicit save, not on Reset or close alone. Only explicit pin changes update existing pin flags. The queue orders saves and subsequent reads within one tab; it does not serialize other tabs.

Read again before saving automatic corrections. Drop corrections where the stored position changed; if the read fails, send the writer’s own move and keep corrections pending. Layout slots always hold untraded positions. Alias reveals project those slots onto the visible pair; only a partner without a saved slot travels with a save under the same guard. A refused batch is settled as its individual cards are saved.

A move omits `pinned`. Normally a pin PUT omits coordinates, changes only the pin of an existing row (404 if missing), and displays the returned slot. Old full PUTs still update both. For a new card, `initial: true` supplies an insert position only: another window may already have moved it. Also include coordinates for a freshly checked correction or this window’s failed move while the card still has a warning. A pin during Apply’s read excludes that card; after the batch goes out, restore its previous whole-number slot rather than comparing canvas pixels. Pin flags never trade places.

Layouts for abandoned opening sets may accumulate. As an exception to ADR 0009, omit the entire `windowCanvasState` list and report this in `omitted.windowCanvasState` if it exceeds the row limit or would take the export over budget. Keep the limits on the remaining tables.
