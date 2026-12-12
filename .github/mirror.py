"""Mirror the published package bytes only. Never install or run package code."""

import base64
import hashlib
import io
import json
from pathlib import Path
import re
import tarfile
from urllib.request import urlopen


PACKAGE = "notification-bridge"
REGISTRY = f"https://registry.npmjs.org/{PACKAGE}"
ROOT = Path(__file__).resolve().parent.parent
PUBLIC_FILE = re.compile(r"README\.md|package\.json|(?:bin|src)/[A-Za-z0-9_-]+\.mjs")


def fetch(url):
    with urlopen(url, timeout=30) as response:
        return response.read()


def stable_version(version):
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
        raise ValueError("Expected a stable npm version")
    return tuple(map(int, version.split(".")))


def package_files(metadata):
    version = metadata["version"]
    archive = fetch(f"{REGISTRY}/-/{PACKAGE}-{version}.tgz")
    integrity = "sha512-" + base64.b64encode(hashlib.sha512(archive).digest()).decode()
    if integrity != metadata["dist"]["integrity"]:
        raise ValueError("npm package integrity check failed")
    files = {}
    with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as tar:
        for member in tar:
            name = member.name.removeprefix("package/")
            if (not member.isfile() or not member.name.startswith("package/")
                    or not PUBLIC_FILE.fullmatch(name) or name in files):
                raise ValueError("Unexpected npm package layout; review the mirror allowlist")
            files[name] = tar.extractfile(member).read()
    manifest = json.loads(files["package.json"])
    if manifest["name"] != PACKAGE or manifest["version"] != version:
        raise ValueError("Package name or version mismatch")
    if not {"README.md", "bin/cli.mjs", "bin/mcp.mjs", "src/index.mjs"} <= files.keys():
        raise ValueError("Missing public package files")
    return files


def main():
    metadata = json.loads(fetch(f"{REGISTRY}/latest"))
    version = metadata["version"]
    latest = stable_version(version)
    manifest = ROOT / "package.json"
    if manifest.exists() and latest <= stable_version(json.loads(manifest.read_bytes())["version"]):
        return
    files = package_files(metadata)
    for folder in ("bin", "src"):
        directory = ROOT / folder
        directory.mkdir(exist_ok=True)
        for path in directory.glob("*.mjs"):
            name = path.relative_to(ROOT).as_posix()
            if PUBLIC_FILE.fullmatch(name) and name not in files:
                path.unlink()
    for name, data in files.items():
        (ROOT / name).write_bytes(data)
    print(version)


if __name__ == "__main__":
    main()
