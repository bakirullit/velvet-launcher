#!/usr/bin/env python3
"""
Builds a dedicated NeoForge 1.21.1 server package from the NorthGrid client modpack.
Filters client-only mods via TOML metadata and known client mod IDs, injects the
latest built aitu_auth_server JAR, writes default server files, and optionally
creates server-pack.zip for single-file FTP upload.
"""

from __future__ import annotations

import argparse
import re
import shutil
import sys
import tomllib
import zipfile
from pathlib import Path

DEFAULT_SOURCE = Path("/home/bakirullit/Desktop/northgrid-project/modpack")
DEFAULT_OUTPUT = Path("/home/bakirullit/Desktop/northgrid-project/server-pack")
DEFAULT_REMOVED_DIR = Path("/home/bakirullit/Desktop/northgrid-project/server-pack-removed-client-mods")
DEFAULT_AUTH_MOD_DIR = Path("/home/bakirullit/Desktop/server_auth_mod")

SYNC_DIRS = (
    "mods",
    "config",
    "kubejs",
    "defaultconfigs",
    "blueprints",
    "global_packs",
)

PRESERVE_IN_OUTPUT = {"world", "logs", "crash-reports", "server.properties"}

EXCLUDED_REL_PATHS = {
    "options.txt",
    "servers.dat",
    "servers.dat_old",
    "config/aitu_client_config.json",
    "config/aitu_session.json",
}

EXCLUDED_ROOT_DIRS = {"resourcepacks", "shaderpacks"}

PROTECTED_SHARED_LIBS = {
    "architectury",
    "clothconfig",
    "geckolib",
    "curios",
    "botarium",
    "resourcefullib",
    "moonlight",
    "balm",
    "puzzleslib",
    "supermartijn642corelib",
    "yungsapi",
    "placebo",
    "bookshelf",
    "citadel",
    "kotlinforforge",
    "octolib",
    "fzzyconfig",
    "azurelib",
    "lendercataclysm",
}

CLIENT_ONLY_MOD_IDS = {
    "embeddium",
    "rubidium",
    "sodium",
    "oculus",
    "iris",
    "distanthorizons",
    "entityculling",
    "immediatelyfast",
    "dynamiclights",
    "soundphysics",
    "ambientsounds",
    "presencefootsteps",
    "visuality",
    "chatheads",
    "blur",
    "legendarytooltips",
    "mousetweaks",
    "inventoryprofiles",
    "controlling",
    "toastcontrol",
    "fancymenu",
    "drippyloadingscreen",
    "authme",
    "oauth",
    "reauth",
    "skinlayers3d",
    "notenoughanimations",
    "firstperson",
    "cameraoverhaul",
    "shutupexperimentalsettings",
    "badoptimizations",
    "moreculling",
    "bobby",
}

SERVER_PROPERTIES_CONTENT = """# NorthGrid1211 Dedicated Server Properties
online-mode=false
motd=AITU Gaming \\u2014 NorthGrid | Ascension of Ages
max-players=60
view-distance=8
simulation-distance=6
max-tick-time=180000
allow-flight=true
enforce-secure-profile=false
spawn-protection=0
server-port=25565
"""


def norm(value: str) -> str:
    return re.sub(r"[^a-z0-9]", "", value.lower())


def parse_mod_metadata(jar_path: Path) -> tuple[list[str], str | None]:
    """
    Returns (mod_ids, client_only_reason_or_none) by inspecting neoforge.mods.toml / mods.toml
    and matching known client-only IDs/filenames while protecting shared libraries.
    """
    mod_ids: list[str] = []
    toml_client_only = False

    try:
        with zipfile.ZipFile(jar_path, "r") as zf:
            toml_name = None
            for candidate in ("META-INF/neoforge.mods.toml", "META-INF/mods.toml"):
                if candidate in zf.namelist():
                    toml_name = candidate
                    break

            if toml_name:
                raw_text = zf.read(toml_name).decode("utf-8", errors="replace")
                data = tomllib.loads(raw_text)

                for mod_entry in data.get("mods", []) or []:
                    if isinstance(mod_entry, dict) and mod_entry.get("modId"):
                        mod_ids.append(str(mod_entry["modId"]))

                # Check [[dependencies.<modId>]] entries targeting minecraft or neoforge
                deps_root = data.get("dependencies", {}) or {}
                target_sides: list[str] = []
                if isinstance(deps_root, dict):
                    for dep_list in deps_root.values():
                        if not isinstance(dep_list, list):
                            continue
                        for dep in dep_list:
                            if not isinstance(dep, dict):
                                continue
                            dep_id = str(dep.get("modId", "")).lower()
                            if dep_id in ("minecraft", "neoforge"):
                                side = str(dep.get("side", "BOTH")).strip().upper()
                                target_sides.append(side)

                if target_sides and all(s == "CLIENT" for s in target_sides):
                    toml_client_only = True
    except Exception:
        pass

    norm_ids = {norm(mid) for mid in mod_ids if mid}
    norm_stem = norm(jar_path.stem)

    # Protect shared libraries
    for protected in PROTECTED_SHARED_LIBS:
        if protected in norm_ids or norm_stem.startswith(protected):
            return mod_ids, None

    if toml_client_only:
        return mod_ids, "toml:side=CLIENT"

    for client_id in CLIENT_ONLY_MOD_IDS:
        if client_id in norm_ids or norm_stem.startswith(client_id):
            return mod_ids, f"known-client-mod:{client_id}"

    return mod_ids, None


def find_server_auth_jar(auth_mod_dir: Path) -> Path | None:
    candidates: list[Path] = []
    search_roots = [auth_mod_dir / "server" / "build" / "libs", auth_mod_dir]
    seen: set[Path] = set()

    for root in search_roots:
        if not root.exists():
            continue
        pattern = "*.jar" if root.name == "libs" else "**/build/libs/*.jar"
        for jar in root.glob(pattern):
            resolved = jar.resolve()
            if resolved in seen:
                continue
            seen.add(resolved)
            name = jar.name
            if (
                name.startswith("aitu_auth_client")
                or name.endswith("-sources.jar")
                or name.endswith("-dev.jar")
            ):
                continue
            if "aitu_auth_server" in name:
                candidates.append(jar)

    if not candidates:
        return None
    candidates.sort(key=lambda p: p.stat().st_mtime)
    return candidates[-1]


def sync_directories(source: Path, output: Path, dry_run: bool) -> None:
    if not dry_run:
        output.mkdir(parents=True, exist_ok=True)
        for item in output.iterdir():
            if item.name in PRESERVE_IN_OUTPUT:
                continue
            if item.is_dir() and not item.is_symlink():
                shutil.rmtree(item)
            else:
                item.unlink()

    for dirname in SYNC_DIRS:
        src_dir = source / dirname
        if not src_dir.is_dir():
            continue
        if dirname in EXCLUDED_ROOT_DIRS:
            continue

        dst_dir = output / dirname
        if dry_run:
            print(f"[server-pack] [dry-run] Would sync {src_dir} -> {dst_dir}")
            continue

        def _ignore(curr_dir: str, names: list[str]) -> set[str]:
            ignored: set[str] = set()
            curr_path = Path(curr_dir)
            for name in names:
                rel = (curr_path / name).relative_to(source).as_posix()
                if rel in EXCLUDED_REL_PATHS:
                    ignored.add(name)
                elif dirname == "mods" and name.startswith("aitu_auth_client") and name.endswith(".jar"):
                    ignored.add(name)
            return ignored

        shutil.copytree(src_dir, dst_dir, ignore=_ignore, dirs_exist_ok=True)


def filter_client_mods(
    source_mods: Path,
    output_mods: Path,
    removed_dir: Path,
    dry_run: bool,
) -> tuple[int, list[tuple[str, str]]]:
    scan_dir = source_mods if dry_run else output_mods
    if not scan_dir.is_dir():
        return 0, []

    if not dry_run:
        removed_dir.mkdir(parents=True, exist_ok=True)
        for old in removed_dir.glob("*.jar"):
            old.unlink()

    kept = 0
    removed: list[tuple[str, str]] = []

    for jar in sorted(scan_dir.glob("*.jar"), key=lambda p: p.name.lower()):
        if dry_run and jar.name.startswith("aitu_auth_client"):
            removed.append((jar.name, "excluded-client-auth-mod"))
            continue

        _, reason = parse_mod_metadata(jar)
        if reason:
            removed.append((jar.name, reason))
            if not dry_run:
                shutil.move(str(jar), str(removed_dir / jar.name))
        else:
            kept += 1

    return kept, removed


def create_archive(output: Path, archive_path: Path) -> None:
    targets = ("mods", "config", "kubejs", "defaultconfigs", "eula.txt", "server.properties")
    if archive_path.exists():
        archive_path.unlink()

    with zipfile.ZipFile(archive_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        for name in targets:
            item = output / name
            if not item.exists():
                continue
            if item.is_file():
                zf.write(item, arcname=name)
            else:
                for file_path in sorted(item.rglob("*")):
                    if file_path.is_file():
                        zf.write(file_path, arcname=file_path.relative_to(output).as_posix())


def main() -> int:
    parser = argparse.ArgumentParser(description="Build dedicated NeoForge 1.21.1 server pack")
    parser.add_argument("--source", type=Path, default=DEFAULT_SOURCE)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument("--removed-dir", type=Path, default=DEFAULT_REMOVED_DIR)
    parser.add_argument("--auth-mod-dir", type=Path, default=DEFAULT_AUTH_MOD_DIR)
    parser.add_argument("--archive", action="store_true", help="Create server-pack.zip alongside output directory")
    parser.add_argument("--dry-run", action="store_true", help="Analyze and print report without writing files")
    args = parser.parse_args()

    source: Path = args.source.resolve()
    output: Path = args.output.resolve()
    removed_dir: Path = args.removed_dir.resolve()
    auth_mod_dir: Path = args.auth_mod_dir.resolve()

    if not source.is_dir():
        print(f"[server-pack:error] Source modpack directory not found: {source}", file=sys.stderr)
        return 1

    print(f"[server-pack] Source      : {source}")
    print(f"[server-pack] Output      : {output}")
    print(f"[server-pack] Removed dir : {removed_dir}")
    print(f"[server-pack] Auth mod dir: {auth_mod_dir}")
    print(f"[server-pack] Dry run     : {args.dry_run}")

    sync_directories(source, output, args.dry_run)
    kept, removed = filter_client_mods(source / "mods", output / "mods", removed_dir, args.dry_run)

    server_auth_jar = find_server_auth_jar(auth_mod_dir)
    if server_auth_jar is None:
        print(f"[server-pack:error] No built aitu_auth_server*.jar found in {auth_mod_dir}", file=sys.stderr)
        return 1

    if args.dry_run:
        print(f"[server-pack] [dry-run] Would inject server auth mod: {server_auth_jar.name}")
    else:
        output_mods = output / "mods"
        output_mods.mkdir(parents=True, exist_ok=True)
        for old_srv in output_mods.glob("aitu_auth_server*.jar"):
            old_srv.unlink()
        shutil.copy2(server_auth_jar, output_mods / server_auth_jar.name)
        kept += 1

        eula_path = output / "eula.txt"
        eula_path.write_text("eula=true\n", encoding="utf-8")

        props_path = output / "server.properties"
        if not props_path.exists():
            props_path.write_text(SERVER_PROPERTIES_CONTENT, encoding="utf-8")

    print("\n[server-pack] === Summary ===")
    print(f"[server-pack] Kept: {kept} mods (including {server_auth_jar.name})")
    print(f"[server-pack] Removed: {len(removed)} client-only mods")
    for jar_name, reason in removed:
        print(f"  - {jar_name} ({reason})")

    if args.archive:
        archive_path = output.parent / "server-pack.zip"
        if args.dry_run:
            print(f"[server-pack] [dry-run] Would create archive: {archive_path}")
        else:
            print(f"[server-pack] Creating archive: {archive_path} ...")
            create_archive(output, archive_path)
            size_mb = archive_path.stat().st_size / (1024 * 1024)
            print(f"[server-pack] Archive ready: {archive_path} ({size_mb:.1f} MiB)")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())

