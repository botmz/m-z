#!/usr/bin/env python3
"""Download and verify the pinned Argos model for the Railway image."""

from __future__ import annotations

import hashlib
import os
import sys
from pathlib import Path
from urllib.request import Request, urlopen

from argos_worker import MAX_MODEL_BYTES, MODEL_SHA256, MODEL_URL


def main() -> None:
    if len(sys.argv) != 2:
        raise SystemExit("Usage: download_argos_model.py OUTPUT_FILE")

    output = Path(sys.argv[1])
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary = output.with_name(f".{output.name}.part")
    digest = hashlib.sha256()
    size = 0
    request = Request(MODEL_URL, headers={"User-Agent": "MZ-Argos-Offline/1.0"})

    try:
        with urlopen(request, timeout=90) as response, temporary.open("wb") as archive:
            content_length = response.headers.get("Content-Length")
            if content_length and int(content_length) > MAX_MODEL_BYTES:
                raise ValueError("Argos model archive exceeds the configured size limit")
            while chunk := response.read(1024 * 1024):
                size += len(chunk)
                if size > MAX_MODEL_BYTES:
                    raise ValueError("Argos model archive exceeds the configured size limit")
                digest.update(chunk)
                archive.write(chunk)
            archive.flush()
            os.fsync(archive.fileno())
    except Exception:
        temporary.unlink(missing_ok=True)
        raise

    if digest.hexdigest() != MODEL_SHA256:
        temporary.unlink(missing_ok=True)
        raise SystemExit("Argos model SHA-256 did not match the pinned artifact")

    os.replace(temporary, output)
    print(f"Downloaded and verified pinned Argos model ({size} bytes)")


if __name__ == "__main__":
    main()
