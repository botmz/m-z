---
name: Periodic signature destinations
description: The owner's decision about selecting several destinations while keeping periodic signature settings independent.
---

Periodic signatures can be enabled for multiple destinations at once, but each destination must retain its own interval, text, image, link, and delivery counter. Bulk recipient selection changes only each destination's enabled state; it must not copy one destination's content or settings to another.

**Why:** The owner explicitly chose independent settings when asked whether multi-select should apply one shared configuration or preserve per-channel configuration.

**How to apply:** When changing the periodic-signature UI or API, allow several destinations to receive signatures while saving only the destinations the owner changed. Never synchronize their settings implicitly.
