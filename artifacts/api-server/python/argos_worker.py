#!/usr/bin/env python3
"""Line-oriented CPU worker for the pinned Argos English-to-Arabic model."""

from __future__ import annotations

import hashlib
import json
import os
import resource
import shutil
import sys
import tempfile
import zipfile
from pathlib import Path, PurePosixPath
from urllib.error import URLError
from urllib.request import Request, urlopen

MODEL_URL = "https://argos-net.com/v1/translate-en_ar-1_0.argosmodel"
MODEL_SHA256 = "e2a6e84337f7ebbb55f9dc61dcba3a861c0d786ae5a46fa198fd8d6473f5c775"
MODEL_VERSION = "1.0"
MAX_MODEL_BYTES = 200_000_000
MIN_FREE_BYTES = 220_000_000
MAX_INPUT_BYTES = 1_800

_translator = None
_sentencepiece = None
_runtime = None


class WorkerFailure(Exception):
    def __init__(self, reason: str):
        self.reason = reason


def _data_directory() -> Path:
    configured = os.environ.get("ARGOS_DATA_DIR", "").strip()
    if configured:
        return Path(configured).expanduser()
    if Path("/data").is_dir():
        return Path("/data/argos")
    return Path.home() / ".local" / "share" / "argos"


def _write_response(response: dict) -> None:
    try:
        statm = Path("/proc/self/statm").read_text(encoding="ascii").split()
        response["rssBytes"] = int(statm[1]) * os.sysconf("SC_PAGE_SIZE")
    except (OSError, IndexError, ValueError):
        response["rssBytes"] = None
    usage = resource.getrusage(resource.RUSAGE_SELF)
    response["cpuUserSeconds"] = usage.ru_utime
    response["cpuSystemSeconds"] = usage.ru_stime
    sys.stdout.write(json.dumps(response, ensure_ascii=False, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def _load_runtime():
    global _runtime
    if _runtime is not None:
        return _runtime
    try:
        import ctranslate2
        import sentencepiece
    except Exception as error:
        raise WorkerFailure("engine_unavailable") from error
    _runtime = (ctranslate2, sentencepiece)
    return _runtime


def _safe_extract(archive: zipfile.ZipFile, destination: Path) -> None:
    root = destination.resolve()
    for member in archive.infolist():
        relative = PurePosixPath(member.filename)
        if relative.is_absolute() or ".." in relative.parts:
            raise WorkerFailure("invalid_model")
        target = (destination / Path(*relative.parts)).resolve()
        if target != root and root not in target.parents:
            raise WorkerFailure("invalid_model")
        if (member.external_attr >> 16) & 0o170000 == 0o120000:
            raise WorkerFailure("invalid_model")
    archive.extractall(destination)


def _install_model(data_directory: Path) -> Path:
    data_directory.mkdir(parents=True, exist_ok=True)
    model_directory = data_directory / "en-ar-1.0"
    marker = model_directory / ".source-sha256"
    expected_files = (model_directory / "model" / "model.bin", model_directory / "sentencepiece.model")

    if marker.is_file() and marker.read_text(encoding="ascii").strip() == MODEL_SHA256:
        if all(file.is_file() for file in expected_files):
            return model_directory
        raise WorkerFailure("invalid_model")
    if model_directory.exists():
        # Never replace an unknown or partially written model directory silently.
        raise WorkerFailure("invalid_model")

    lock_path = data_directory / ".argos-model-install.lock"
    try:
        import fcntl

        with lock_path.open("a+b") as lock_file:
            fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX)
            if marker.is_file() and marker.read_text(encoding="ascii").strip() == MODEL_SHA256:
                if all(file.is_file() for file in expected_files):
                    return model_directory
                raise WorkerFailure("invalid_model")
            if model_directory.exists():
                raise WorkerFailure("invalid_model")
            return _download_and_install(data_directory, model_directory)
    except OSError as error:
        raise WorkerFailure("model_download") from error


def _download_and_install(data_directory: Path, model_directory: Path) -> Path:
    try:
        if shutil.disk_usage(data_directory).free < MIN_FREE_BYTES:
            raise WorkerFailure("storage_unavailable")
        with tempfile.TemporaryDirectory(prefix=".argos-install-", dir=data_directory) as temporary_name:
            temporary = Path(temporary_name)
            archive_path = temporary / "model.argosmodel"
            digest = hashlib.sha256()
            size = 0
            bundled_path = os.environ.get("ARGOS_BUNDLED_MODEL_FILE", "").strip()
            bundled_archive = Path(bundled_path) if bundled_path else None
            if bundled_archive and bundled_archive.is_file():
                if bundled_archive.stat().st_size > MAX_MODEL_BYTES:
                    raise WorkerFailure("invalid_model")
                with bundled_archive.open("rb") as source, archive_path.open("wb") as archive_file:
                    while chunk := source.read(1024 * 1024):
                        size += len(chunk)
                        digest.update(chunk)
                        archive_file.write(chunk)
            else:
                request = Request(MODEL_URL, headers={"User-Agent": "MZ-Argos-Offline/1.0"})
                with urlopen(request, timeout=60) as response, archive_path.open("wb") as archive_file:
                    content_length = response.headers.get("Content-Length")
                    if content_length and int(content_length) > MAX_MODEL_BYTES:
                        raise WorkerFailure("invalid_model")
                    while chunk := response.read(1024 * 1024):
                        size += len(chunk)
                        if size > MAX_MODEL_BYTES:
                            raise WorkerFailure("invalid_model")
                        digest.update(chunk)
                        archive_file.write(chunk)
            if digest.hexdigest() != MODEL_SHA256:
                raise WorkerFailure("model_download")

            extracted = temporary / "extracted"
            extracted.mkdir()
            with zipfile.ZipFile(archive_path) as archive:
                _safe_extract(archive, extracted)
            packaged_model = extracted / "en_ar"
            metadata_path = packaged_model / "metadata.json"
            if not metadata_path.is_file():
                raise WorkerFailure("invalid_model")
            metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
            if (
                metadata.get("from_code") != "en"
                or metadata.get("to_code") != "ar"
                or metadata.get("package_version") != MODEL_VERSION
                or not (packaged_model / "model" / "model.bin").is_file()
                or not (packaged_model / "sentencepiece.model").is_file()
            ):
                raise WorkerFailure("invalid_model")
            (packaged_model / ".source-sha256").write_text(MODEL_SHA256, encoding="ascii")
            os.replace(packaged_model, model_directory)
            return model_directory
    except WorkerFailure:
        raise
    except (URLError, TimeoutError, OSError, zipfile.BadZipFile, json.JSONDecodeError) as error:
        raise WorkerFailure("model_download") from error


def _load_model():
    global _translator, _sentencepiece
    if _translator is not None and _sentencepiece is not None:
        return _translator, _sentencepiece

    ctranslate2, sentencepiece = _load_runtime()
    try:
        model_directory = _install_model(_data_directory())
        processor = sentencepiece.SentencePieceProcessor(
            model_file=str(model_directory / "sentencepiece.model")
        )
        translator = ctranslate2.Translator(
            str(model_directory / "model"),
            device="cpu",
            inter_threads=1,
            intra_threads=1,
            compute_type="int8",
        )
    except WorkerFailure:
        raise
    except Exception as error:
        raise WorkerFailure("invalid_model") from error

    _sentencepiece = processor
    _translator = translator
    return translator, processor


def _handle(request: dict) -> dict:
    request_id = request.get("id")
    operation = request.get("op")
    if operation not in {"warmup", "translate"}:
        return {"id": request_id, "ok": False, "reason": "engine_unavailable"}
    try:
        translator, processor = _load_model()
        if operation == "warmup":
            return {"id": request_id, "ok": True, "ready": True}
        text = request.get("text")
        if not isinstance(text, str) or not text.strip() or len(text.encode("utf-8")) > MAX_INPUT_BYTES:
            raise WorkerFailure("invalid_request")
        tokens = processor.encode(text, out_type=str)
        results = translator.translate_batch(
            [tokens],
            batch_type="tokens",
            max_batch_size=1,
            beam_size=4,
            num_hypotheses=1,
            length_penalty=0.2,
            replace_unknowns=True,
        )
        translated = processor.decode_pieces(results[0].hypotheses[0]).replace("▁", " ").replace("_", " ").strip()
        if not translated:
            raise WorkerFailure("empty_translation")
        return {"id": request_id, "ok": True, "text": translated}
    except WorkerFailure as error:
        return {"id": request_id, "ok": False, "reason": error.reason}
    except Exception:
        # Do not print the exception: third-party libraries may include input text.
        return {"id": request_id, "ok": False, "reason": "inference_failed"}


def main() -> None:
    os.environ.setdefault("OMP_NUM_THREADS", "1")
    os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
    for line in sys.stdin:
        try:
            request = json.loads(line)
            response = _handle(request if isinstance(request, dict) else {})
        except Exception:
            response = {"id": None, "ok": False, "reason": "invalid_request"}
        _write_response(response)


if __name__ == "__main__":
    main()
