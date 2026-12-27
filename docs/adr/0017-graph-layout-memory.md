# 0017 — Graph layouts outlive their windows

A writer can close a graph and return to the same arrangement on another device. The Story Graph reads the story’s existing card positions. A new Focused Graph uses `fg-` plus the sorted, distinct opening entry IDs joined by commas in place of a window ID. For keys over 200 characters, use `fg-` plus the hex SHA-256 digest of the UTF-8 key. Editing the focal set does not change this identity. Restored windows without a key keep their old per-window lifetime.

Loading never writes. Separate saved cards less than half a card apart on both axes, giving pins priority. Include those corrections with the next explicit save, not on Reset or close alone. Only explicit pin changes update existing pin flags. The queue orders saves and subsequent reads within one tab; it does not serialize other tabs.

Layouts for abandoned opening sets may accumulate. As an exception to ADR 0009, omit the entire `windowCanvasState` list and report this in `omitted.windowCanvasState` if it exceeds the row limit or would take the export over budget. Keep the limits on the remaining tables.
