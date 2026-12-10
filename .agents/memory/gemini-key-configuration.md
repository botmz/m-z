---
name: Gemini key configuration
description: The owner stores comma-separated Gemini keys in Railway's existing variable.
---

Railway may store multiple Gemini API keys as comma-separated values inside the existing `GEMINI_API_KEY` variable.

**Why:** The owner added multiple keys to the legacy variable rather than creating a separate plural variable. The translation code supports both this format and `GEMINI_API_KEYS`.

**How to apply:** Preserve key order and never print or request the key values in chat.
