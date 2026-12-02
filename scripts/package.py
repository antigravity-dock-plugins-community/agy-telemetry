from __future__ import annotations

import hashlib
import json
import re
import zipfile
from pathlib import Path

PLUGIN_DIR = Path(__file__).resolve().parent.parent
DIST_DIR = PLUGIN_DIR / "dist"

VALID_PLUGIN_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-_]{1,63}$")
GENERIC_RUNTIMES = {
    "node",
    "node.exe",
    "python",
    "python.exe",
    "pythonw",
    "powershell",
    "pwsh",
    "cmd",
    "wscript",
}

INCLUDE_FILES = {"index.js", "package.json", "agy-plugin.json"}
INCLUDE_DIRS = {"lib"}
SKIP_SUFFIXES = {".pyc", ".pyo", ".pid", ".log"}


def verify_zip(zip_path: Path) -> dict[str, object]:
    with zipfile.ZipFile(zip_path, "r") as zf:
        corrupted = zf.testzip()
        if corrupted is not None:
            raise ValueError(f"Corrupted ZIP entry {corrupted!r}")
        names = zf.namelist()
        if "agy-plugin.json" not in names:
            raise ValueError("Missing agy-plugin.json at archive root")
        for name in names:
            if name.startswith("/") or name.startswith("\\") or ":" in name:
                raise ValueError(f"Unsafe path {name!r}")
            parts = [p for p in name.replace("\\", "/").split("/") if p]
            if ".." in parts:
                raise ValueError(f"Path traversal entry {name!r}")
        manifest = json.loads(zf.read("agy-plugin.json").decode("utf-8"))
        if manifest.get("schemaVersion") != 1:
            raise ValueError(f"Invalid schemaVersion: {manifest.get('schemaVersion')!r}")
        if not VALID_PLUGIN_ID_RE.match(str(manifest.get("id") or "")):
            raise ValueError(f"Invalid id: {manifest.get('id')!r}")
        pm = str(manifest.get("processMatch") or "").strip()
        if not pm or pm.lower() in GENERIC_RUNTIMES:
            raise ValueError(f"Invalid processMatch: {pm!r}")

    sha256 = hashlib.sha256(zip_path.read_bytes()).hexdigest()
    return {
        "path": str(zip_path),
        "files": len(names),
        "size": zip_path.stat().st_size,
        "sha256": sha256,
        "version": manifest.get("version"),
    }


def main() -> int:
    pkg = json.loads((PLUGIN_DIR / "package.json").read_text(encoding="utf-8"))
    manifest = json.loads((PLUGIN_DIR / "agy-plugin.json").read_text(encoding="utf-8"))

    version = str(pkg["version"]).strip()
    if str(manifest.get("version") or "").strip() != version:
        raise ValueError(f"Version mismatch: package.json={version} vs agy-plugin.json={manifest.get('version')}")

    DIST_DIR.mkdir(parents=True, exist_ok=True)
    zip_path = DIST_DIR / f"agy-telemetry-v{version}.zip"
    tmp_path = DIST_DIR / f".{zip_path.name}.tmp"

    for stale in DIST_DIR.glob("agy-telemetry*.zip"):
        if stale != zip_path:
            stale.unlink(missing_ok=True)

    files_to_pack: list[Path] = []
    for item in sorted(PLUGIN_DIR.rglob("*"), key=lambda p: p.relative_to(PLUGIN_DIR).as_posix().lower()):
        if not item.is_file():
            continue
        rel = item.relative_to(PLUGIN_DIR)
        if len(rel.parts) == 1 and rel.name in INCLUDE_FILES:
            files_to_pack.append(item)
        elif rel.parts[0] in INCLUDE_DIRS and item.suffix.lower() not in SKIP_SUFFIXES:
            files_to_pack.append(item)

    with zipfile.ZipFile(tmp_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        for file_path in files_to_pack:
            zf.write(file_path, arcname=file_path.relative_to(PLUGIN_DIR).as_posix())

    tmp_path.replace(zip_path)
    info = verify_zip(zip_path)
    print(f"[OK] {zip_path.name} | v{info['version']} | files={info['files']} | size={info['size']} | sha256={info['sha256']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
