---
name: Telegram link filtering
description: Source-message link removal behavior and content preservation.
---

When a route's link-removal option is enabled, remove links from source-message text while preserving the rest of the text and attached media. For hidden Telegram text-link entities, keep the visible label as plain text. Never skip a whole post only because it contains a link. Do not apply source-link filtering to a configured destination signature: preserve its exact text, URLs, line breaks, and whitespace.

Generated market-price text is outside the URL filter and remains. Keep route-level source-reference removal separate so it removes only the selected source's references.

**Why:** The owner wants source links removed without losing useful content, media, or the complete destination signature, including its links.

**How to apply:** Sanitize source content before delivery only; append configured destination signatures verbatim; rebuild unstarted queued plans when link handling changes; keep route-specific filters isolated.
