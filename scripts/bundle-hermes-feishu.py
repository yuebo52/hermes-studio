#!/usr/bin/env python3
"""Bundle the official Hermes Feishu / Lark platform plugin into /opt/hermes/plugins/platforms/feishu."""

from __future__ import annotations

import importlib.metadata
import importlib.util
import io
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path, PurePosixPath

HERMES_ROOT = Path("/opt/hermes")
CATALOG_FILE = HERMES_ROOT / "plugin-catalog" / "feishu.yaml"
PLATFORMS_DIR = HERMES_ROOT / "plugins" / "platforms"
TARGET_DIR = PLATFORMS_DIR / "feishu"
HOMES_PY = HERMES_ROOT / "hermes_cli" / "left_core_migration" / "homes.py"

DEFAULT_REPO = "https://github.com/NousResearch/hermes-official-plugins"
DEFAULT_SHA = "7828002508f90f974b9381c6c0dcc5a72e044526"
DEFAULT_SUBDIR = "feishu"

REQUIRED_FILES = (
    "plugin.yaml",
    "__init__.py",
    "register.py",
    "adapter.py",
    "gateway_env.py",
    "feishu_doc_tool.py",
    "feishu_drive_tool.py",
)

REGISTER_TARGET = 'return _ships("plugins.platforms", "plugins.platforms.feishu") or _ships("tools", "tools.feishu_doc_tool")'
REGISTER_REPLACEMENT = 'return _ships("tools", "tools.feishu_doc_tool")'

HOMES_TARGET = (
    "def plugin_present(plugin: str, home: Path) -> bool:\n"
    '    """Installed in *home* (enabled or not: a user who disabled it chose to). Read-only."""\n'
    '    return (home / "plugins" / plugin).is_dir()'
)
HOMES_REPLACEMENT = (
    "def plugin_present(plugin: str, home: Path) -> bool:\n"
    '    """Installed in *home* (enabled or not: a user who disabled it chose to) or bundled as a platform plugin. Read-only."""\n'
    '    if (home / "plugins" / plugin).is_dir():\n'
    "        return True\n"
    "    try:\n"
    "        from hermes_cli.plugin_identity import bundled_plugins_dir\n"
    '        bundled = bundled_plugins_dir() / "platforms" / plugin\n'
    '        return bundled.is_dir() and ((bundled / "plugin.yaml").exists() or (bundled / "plugin.yml").exists())\n'
    "    except Exception:\n"
    "        return False"
)


def parse_catalog_yaml(path: Path) -> dict[str, str]:
    result: dict[str, str] = {}
    if not path.is_file():
        return result
    text = path.read_text(encoding="utf-8")
    try:
        import yaml  # type: ignore

        data = yaml.safe_load(text)
        if isinstance(data, dict):
            for key in ("repo", "sha", "subdir"):
                val = data.get(key)
                if isinstance(val, str) and val.strip():
                    result[key] = val.strip()
            return result
    except Exception:
        pass
    for key in ("repo", "sha", "subdir"):
        match = re.search(rf"^{key}:\s*['\"]?([^'\"\n#]+?)['\"]?\s*$", text, re.MULTILINE)
        if match:
            result[key] = match.group(1).strip()
    return result


def resolve_source() -> tuple[str, str]:
    catalog = parse_catalog_yaml(CATALOG_FILE)
    repo = os.environ.get("FEISHU_PLUGIN_REPO", "").strip() or catalog.get("repo") or DEFAULT_REPO
    sha = os.environ.get("FEISHU_PLUGIN_SHA", "").strip() or catalog.get("sha") or DEFAULT_SHA
    subdir = os.environ.get("FEISHU_PLUGIN_SUBDIR", "").strip() or catalog.get("subdir") or DEFAULT_SUBDIR
    subdir = subdir.strip("/")
    explicit_url = os.environ.get("FEISHU_PLUGIN_TARBALL_URL", "").strip()
    if explicit_url:
        return explicit_url, subdir

    parsed = urllib.parse.urlparse(repo)
    path_parts = [part for part in parsed.path.split("/") if part]
    if parsed.netloc not in {"github.com", "www.github.com"} or len(path_parts) < 2:
        raise ValueError(f"Unsupported Feishu plugin repo URL: {repo!r}")
    owner = path_parts[0]
    repo_name = path_parts[1].removesuffix(".git")
    url = f"https://codeload.github.com/{owner}/{repo_name}/tar.gz/{sha}"
    return url, subdir


def download_tarball(url: str) -> bytes:
    last_err: Exception | None = None
    for attempt in range(1, 4):
        try:
            print(f"[bundle-feishu] Downloading {url} (attempt {attempt}/3)...", flush=True)
            req = urllib.request.Request(url, headers={"User-Agent": "hermes-studio-docker-build"})
            with urllib.request.urlopen(req, timeout=60) as resp:
                data = resp.read()
            if not data:
                raise RuntimeError("Downloaded tarball is empty")
            print(f"[bundle-feishu] Downloaded {len(data)} bytes.", flush=True)
            return data
        except (urllib.error.URLError, TimeoutError, RuntimeError, OSError) as exc:
            last_err = exc
            print(f"[bundle-feishu] Attempt {attempt} failed: {exc}", file=sys.stderr, flush=True)
            if attempt < 3:
                time.sleep(2 * attempt)
    raise RuntimeError(f"Failed to download Feishu plugin tarball from {url}: {last_err}")


def extract_plugin(tar_bytes: bytes, subdir: str) -> None:
    PLATFORMS_DIR.mkdir(parents=True, exist_ok=True)
    subdir_parts = PurePosixPath(subdir).parts
    if not subdir_parts or ".." in subdir_parts:
        raise ValueError(f"Invalid plugin subdir: {subdir!r}")

    stage_dir = Path(tempfile.mkdtemp(prefix=".feishu-stage-", dir=str(PLATFORMS_DIR)))
    backup_dir: Path | None = None
    extracted_count = 0
    try:
        stage_resolved = stage_dir.resolve()
        with tarfile.open(fileobj=io.BytesIO(tar_bytes), mode="r:gz") as tf:
            for member in tf.getmembers():
                raw_name = member.name.replace("\\", "/")
                if raw_name.startswith("/"):
                    raise ValueError(f"Refusing absolute path in tarball: {member.name!r}")
                posix = PurePosixPath(raw_name)
                if ".." in posix.parts:
                    raise ValueError(f"Refusing path traversal in tarball: {member.name!r}")
                if len(posix.parts) <= 1 + len(subdir_parts):
                    continue
                if posix.parts[1 : 1 + len(subdir_parts)] != subdir_parts:
                    continue
                rel_parts = posix.parts[1 + len(subdir_parts) :]
                if not rel_parts or rel_parts[0] in {"tests", ".gitignore"}:
                    continue
                dest = (stage_dir.joinpath(*rel_parts)).resolve()
                try:
                    dest.relative_to(stage_resolved)
                except ValueError as exc:
                    raise ValueError(f"Extracted path escapes target dir: {member.name!r}") from exc

                if member.issym() or member.islnk():
                    raise ValueError(f"Refusing symlink/hardlink in plugin tarball: {member.name!r}")
                if member.isdir():
                    dest.mkdir(parents=True, exist_ok=True)
                elif member.isfile():
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    src = tf.extractfile(member)
                    if src is None:
                        continue
                    with src, open(dest, "wb") as out:
                        shutil.copyfileobj(src, out)
                    extracted_count += 1

        if extracted_count == 0:
            raise RuntimeError(f"No files extracted for subdir {subdir!r}")

        missing = [name for name in REQUIRED_FILES if not (stage_dir / name).is_file()]
        if missing:
            raise RuntimeError(f"Missing required Feishu plugin files: {', '.join(missing)}")

        for root, dirs, files in os.walk(stage_dir):
            os.chmod(root, 0o755)
            for d in dirs:
                os.chmod(os.path.join(root, d), 0o755)
            for f in files:
                os.chmod(os.path.join(root, f), 0o644)

        patch_register_py(stage_dir / "register.py")

        if TARGET_DIR.exists():
            backup_dir = Path(tempfile.mkdtemp(prefix=".feishu-backup-", dir=str(PLATFORMS_DIR)))
            shutil.rmtree(backup_dir)
            os.replace(TARGET_DIR, backup_dir)
        os.replace(stage_dir, TARGET_DIR)
        if backup_dir is not None and backup_dir.exists():
            shutil.rmtree(backup_dir, ignore_errors=True)
        print(f"[bundle-feishu] Installed {extracted_count} files into {TARGET_DIR}.", flush=True)
    except Exception:
        if stage_dir.exists():
            shutil.rmtree(stage_dir, ignore_errors=True)
        if backup_dir is not None and backup_dir.exists() and not TARGET_DIR.exists():
            os.replace(backup_dir, TARGET_DIR)
        raise


def patch_register_py(register_path: Path) -> None:
    text = register_path.read_text(encoding="utf-8")
    if REGISTER_TARGET in text:
        updated = text.replace(REGISTER_TARGET, REGISTER_REPLACEMENT, 1)
        register_path.write_text(updated, encoding="utf-8")
        print(f"[bundle-feishu] Patched {register_path} (narrowed core_ships_feishu).", flush=True)
    elif REGISTER_REPLACEMENT in text:
        print(f"[bundle-feishu] {register_path} is already patched.", flush=True)
    else:
        raise RuntimeError(
            f"Unexpected core_ships_feishu() format in {register_path}; "
            f"could not find target line: {REGISTER_TARGET!r}"
        )


def patch_left_core_homes() -> None:
    if not HOMES_PY.is_file():
        raise RuntimeError(f"Expected Hermes file not found: {HOMES_PY}")
    text = HOMES_PY.read_text(encoding="utf-8")
    if HOMES_TARGET in text:
        updated = text.replace(HOMES_TARGET, HOMES_REPLACEMENT, 1)
        HOMES_PY.write_text(updated, encoding="utf-8")
        print(f"[bundle-feishu] Patched {HOMES_PY} (bundled platform check in plugin_present).", flush=True)
    elif HOMES_REPLACEMENT in text:
        print(f"[bundle-feishu] {HOMES_PY} is already patched.", flush=True)
    else:
        raise RuntimeError(f"Unexpected plugin_present() format in {HOMES_PY}; refusing to guess patch.")


def parse_version_tuple(version_str: str) -> tuple[int, ...]:
    nums = [int(part) for part in re.findall(r"\d+", version_str.split("-", 1)[0].split("+", 1)[0])]
    return tuple((nums + [0, 0, 0])[:3])


def check_package_version(name: str, minimum: tuple[int, ...], maximum_exclusive: tuple[int, ...] | None = None) -> str:
    version_str = importlib.metadata.version(name)
    parsed = parse_version_tuple(version_str)
    if parsed < minimum:
        raise RuntimeError(f"{name}=={version_str} is below minimum {'.'.join(map(str, minimum))}")
    if maximum_exclusive is not None and parsed >= maximum_exclusive:
        raise RuntimeError(f"{name}=={version_str} is not below {'.'.join(map(str, maximum_exclusive))}")
    return version_str


def verify() -> None:
    lark_ver = check_package_version("lark-oapi", (1, 7, 5), (2, 0, 0))
    qr_ver = check_package_version("qrcode", (7, 4, 2), (8, 0, 0))
    edge_ver = check_package_version("edge-tts", (7, 2, 7))
    if importlib.util.find_spec("lark_oapi") is None:
        raise RuntimeError("importlib.util.find_spec('lark_oapi') returned None")
    import qrcode  # noqa: F401

    print(
        f"[bundle-feishu] Verified Python deps: lark-oapi={lark_ver}, qrcode={qr_ver}, edge-tts={edge_ver}",
        flush=True,
    )

    with tempfile.TemporaryDirectory(prefix="hermes-feishu-verify-") as tmp:
        tmp_home = Path(tmp)
        (tmp_home / ".env").write_text(
            "FEISHU_APP_ID=cli_test_verify\nFEISHU_APP_SECRET=sec_test_verify\n",
            encoding="utf-8",
        )
        env = os.environ.copy()
        env["HERMES_HOME"] = str(tmp_home)
        env["HOME"] = str(tmp_home)
        env.pop("FEISHU_APP_ID", None)
        env.pop("FEISHU_APP_SECRET", None)

        check_code = r"""
import os
import sys
from pathlib import Path

hermes_root = "/opt/hermes"
if hermes_root not in sys.path:
    sys.path.insert(0, hermes_root)

tmp_home = Path(os.environ["HERMES_HOME"])

from gateway.config import Platform
from gateway.platform_registry import platform_registry
from hermes_cli.left_core_migration.homes import plugin_present
from hermes_cli.left_core_migration.migrate import _pending
from hermes_cli.plugins import discover_plugins, get_plugin_manager

assert Platform("feishu").value == "feishu", f"Unexpected Platform('feishu'): {Platform('feishu')!r}"

discover_plugins(force=True)
plugins = get_plugin_manager().list_plugins()
feishu_plugin = next(
    (p for p in plugins if p.get("key") == "platforms/feishu" or p.get("name") == "feishu"),
    None,
)
assert feishu_plugin is not None, f"platforms/feishu not found in plugins: {[p.get('key') for p in plugins]}"
assert feishu_plugin.get("enabled") is True, f"platforms/feishu not enabled: {feishu_plugin!r}"
assert not feishu_plugin.get("error"), f"platforms/feishu reported error: {feishu_plugin!r}"

entry = platform_registry.get("feishu")
assert entry is not None, "platform_registry.get('feishu') returned None"
assert entry.name == "feishu", f"Unexpected entry.name: {entry.name!r}"
assert entry.check_fn() is True, f"entry.check_fn() returned {entry.check_fn()!r}"
assert entry.adapter_factory.__name__ == "FeishuAdapter", f"Unexpected adapter_factory: {entry.adapter_factory!r}"

assert plugin_present("feishu", tmp_home) is True, "left_core_migration.homes.plugin_present('feishu') returned False"

messages = []
pending = _pending(tmp_home, say=messages.append, process_env=False)
assert pending == [], f"Unexpected pending left-core migrations: {pending!r}"
assert messages == [], f"Unexpected left-core migration messages: {messages!r}"

print(f"OK: platform={entry.name}, plugin={feishu_plugin.get('key')}, version={feishu_plugin.get('version')}")
"""
        proc = subprocess.run(
            [sys.executable, "-c", check_code],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        if proc.returncode != 0:
            raise RuntimeError(
                "Feishu bundled plugin verification failed:\n"
                f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
            )
        print(f"[bundle-feishu] {proc.stdout.strip()}", flush=True)


def main() -> int:
    url, subdir = resolve_source()
    tar_bytes = download_tarball(url)
    extract_plugin(tar_bytes, subdir)
    patch_left_core_homes()
    verify()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
