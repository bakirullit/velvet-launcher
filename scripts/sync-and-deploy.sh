#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LAUNCHER_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
UPSTREAM_DIR="${UPSTREAM_DIR:-$HOME/.local/share/RuinaLandLauncher/instances/Ascension of Ages/.minecraft}"
STAGING_DIR="${STAGING_DIR:-$(cd "$LAUNCHER_DIR/.." && pwd)/modpack}"
MOD_PROJECT_DIR="${MOD_PROJECT_DIR:-/home/bakirullit/Desktop/server_auth_mod/client}"
MOD_LIBS_DIR="$MOD_PROJECT_DIR/build/libs"
DIST_PACK_DIR="$LAUNCHER_DIR/dist-pack"
CDN_BASE_URL="${CDN_BASE_URL:-https://cdn.y-not-devs.com}"
R2_REMOTE="${R2_REMOTE:-r2:northgrid-pack}"

DRY_RUN=false
REBUILD_MOD=false
SKIP_SERVER_PACK=false
PACK_VERSION=""

usage() {
  cat <<EOF
Usage: $(basename "$0") [OPTIONS] [VERSION]

Syncs the upstream RuinaLand Ascension of Ages modpack, injects aitu_auth_client,
builds dist-pack/manifest.json, deploys to Cloudflare R2 ($R2_REMOTE),
and builds the dedicated server-pack.

Options:
  --version <ver>     Explicit packVersion (default: auto-increment patch from manifest.json)
  --rebuild-mod       Run ./gradlew build in $MOD_PROJECT_DIR before injecting JAR
  --skip-server-pack  Skip building the dedicated server package
  --dry-run           Simulate rsync, manifest check, rclone, and server-pack without modifying files
  -h, --help          Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      DRY_RUN=true
      shift
      ;;
    --rebuild-mod)
      REBUILD_MOD=true
      shift
      ;;
    --skip-server-pack)
      SKIP_SERVER_PACK=true
      shift
      ;;
    --version)
      PACK_VERSION="${2:?--version requires a value}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      echo "[error] Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
    *)
      if [[ -z "$PACK_VERSION" ]]; then
        PACK_VERSION="$1"
      else
        echo "[error] Unexpected positional argument: $1" >&2
        exit 1
      fi
      shift
      ;;
  esac
done

log() {
  echo "[deploy] $*"
}

die() {
  echo "[deploy:error] $*" >&2
  exit 1
}

for cmd in rsync rclone curl python3 npm; do
  command -v "$cmd" >/dev/null 2>&1 || die "Required command not found: $cmd"
done

[[ -d "$UPSTREAM_DIR" ]] || die "Upstream RuinaLand instance not found: $UPSTREAM_DIR"
if [[ "$REBUILD_MOD" == false ]]; then
  [[ -d "$MOD_LIBS_DIR" ]] || die "Mod libs directory not found: $MOD_LIBS_DIR"
  find "$MOD_LIBS_DIR" -maxdepth 1 -type f -name 'aitu_auth_client-*.jar' \
    ! -name '*-sources.jar' ! -name '*-dev.jar' | grep -q . \
    || die "No built aitu_auth_client-*.jar found in $MOD_LIBS_DIR (aborting before staging sync)"
fi
mkdir -p "$STAGING_DIR"

# Determine packVersion if not explicitly provided
if [[ -z "$PACK_VERSION" ]]; then
  if [[ -f "$DIST_PACK_DIR/manifest.json" ]]; then
    PACK_VERSION="$(python3 - "$DIST_PACK_DIR/manifest.json" <<'PY'
import json, sys
with open(sys.argv[1], 'r', encoding='utf-8') as f:
    ver = str(json.load(f).get('packVersion', '1.0.0')).strip()
parts = ver.split('.')
if len(parts) == 3 and all(p.isdigit() for p in parts):
    parts[2] = str(int(parts[2]) + 1)
    print('.'.join(parts))
else:
    print(f"{ver}-1")
PY
)"
  else
    PACK_VERSION="1.0.0"
  fi
fi

log "Configuration:"
log "  Upstream : $UPSTREAM_DIR"
log "  Staging  : $STAGING_DIR"
log "  Mod libs : $MOD_LIBS_DIR"
log "  Dist dir : $DIST_PACK_DIR"
log "  R2 target: $R2_REMOTE"
log "  CDN URL  : $CDN_BASE_URL"
log "  Version  : $PACK_VERSION"
log "  Dry run  : $DRY_RUN"

# ---------------------------------------------------------------------------
# Step 1 — Sync Upstream Pack
# ---------------------------------------------------------------------------
log "Step 1/5: Syncing upstream modpack files..."
RSYNC_ARGS=(
  -a
  --delete
  --exclude=saves/
  --exclude=logs/
  --exclude=crash-reports/
  --exclude=screenshots/
  --exclude=backups/
  --exclude=options.txt
  --exclude=servers.dat
  --exclude=servers.dat_old
  --exclude=config/aitu_session.json
  --exclude=config/aitu_client_config.json
  --exclude=authlib-injector.log
  --exclude=.DS_Store
  --exclude=Thumbs.db
  --exclude=.git/
)
if [[ "$DRY_RUN" == true ]]; then
  RSYNC_ARGS+=(--dry-run --stats)
fi

rsync "${RSYNC_ARGS[@]}" "$UPSTREAM_DIR/" "$STAGING_DIR/"

# ---------------------------------------------------------------------------
# Step 2 — Inject Custom Auth Mod
# ---------------------------------------------------------------------------
log "Step 2/5: Locating and injecting aitu_auth_client..."
if [[ "$REBUILD_MOD" == true ]]; then
  [[ -x "$MOD_PROJECT_DIR/gradlew" ]] || die "gradlew not found in $MOD_PROJECT_DIR"
  if [[ "$DRY_RUN" == true ]]; then
    log "[dry-run] Would run ./gradlew build in $MOD_PROJECT_DIR"
  else
    (cd "$MOD_PROJECT_DIR" && ./gradlew build)
  fi
fi

[[ -d "$MOD_LIBS_DIR" ]] || die "Mod libs directory not found: $MOD_LIBS_DIR"
MOD_JAR="$(
  find "$MOD_LIBS_DIR" -maxdepth 1 -type f -name 'aitu_auth_client-*.jar' \
    ! -name '*-sources.jar' ! -name '*-dev.jar' \
    | sort -V | tail -n 1
)"
[[ -n "$MOD_JAR" && -f "$MOD_JAR" ]] || die "No built aitu_auth_client-*.jar found in $MOD_LIBS_DIR"
log "Selected auth mod JAR: $MOD_JAR"

if [[ "$DRY_RUN" == true ]]; then
  log "[dry-run] Would replace $STAGING_DIR/mods/aitu_auth_client*.jar with $(basename "$MOD_JAR")"
else
  mkdir -p "$STAGING_DIR/mods"
  rm -f "$STAGING_DIR/mods/"aitu_auth_client*.jar
  cp "$MOD_JAR" "$STAGING_DIR/mods/"
fi

# ---------------------------------------------------------------------------
# Step 3 — Bump Version & Build Manifest
# ---------------------------------------------------------------------------
log "Step 3/5: Building manifest (packVersion=$PACK_VERSION)..."
if [[ "$DRY_RUN" == true ]]; then
  log "[dry-run] Would run: npm run build:manifest -- --version $PACK_VERSION --base-url ${CDN_BASE_URL}/files"
  [[ -f "$DIST_PACK_DIR/manifest.json" ]] || die "dist-pack/manifest.json missing for dry-run validation"
else
  (
    cd "$LAUNCHER_DIR"
    npm run build:manifest -- --version "$PACK_VERSION" --base-url "${CDN_BASE_URL}/files"
  )
fi

MANIFEST_STATS="$(python3 - "$DIST_PACK_DIR/manifest.json" "$DRY_RUN" <<'PY'
import json, sys
dry_run = sys.argv[2] == 'true'
with open(sys.argv[1], 'r', encoding='utf-8') as f:
    data = json.load(f)
files = data.get('files', [])
if not isinstance(files, list) or not files:
    raise SystemExit("manifest.json has no files")
has_auth = any('aitu_auth_client' in str(entry.get('path', '')) for entry in files)
if not has_auth and not dry_run:
    raise SystemExit("manifest.json does not contain aitu_auth_client")
print(f"{data.get('packVersion', 'unknown')}|{len(files)}|{int(has_auth)}")
PY
)"
IFS='|' read -r VERIFIED_VERSION FILE_COUNT HAS_AUTH <<< "$MANIFEST_STATS"
if [[ "$HAS_AUTH" == "1" ]]; then
  log "Manifest verified: packVersion=$VERIFIED_VERSION, files=$FILE_COUNT (contains aitu_auth_client)"
else
  log "[dry-run] Existing manifest.json: packVersion=$VERIFIED_VERSION, files=$FILE_COUNT (aitu_auth_client will be included on real run)"
fi

# ---------------------------------------------------------------------------
# Step 4 — Sync to Cloudflare R2
# ---------------------------------------------------------------------------
log "Step 4/5: Syncing files and manifest to $R2_REMOTE..."
RCLONE_COMMON=()
if [[ "$DRY_RUN" == true ]]; then
  RCLONE_COMMON+=(--dry-run)
fi

if [[ "$DRY_RUN" == true && ! -d "$DIST_PACK_DIR/files" ]]; then
  log "[dry-run] $DIST_PACK_DIR/files does not exist yet (would be created by build:manifest); verifying R2 remote access..."
  rclone ls "$R2_REMOTE" --max-depth 1 >/dev/null
  log "[dry-run] R2 remote $R2_REMOTE is reachable."
else
  rclone sync "$DIST_PACK_DIR/files" "$R2_REMOTE/files" \
    --header-upload "Cache-Control: public, max-age=31536000, immutable" \
    --transfers 16 \
    --checkers 32 \
    --s3-upload-concurrency 8 \
    --s3-chunk-size 16M \
    --progress \
    "${RCLONE_COMMON[@]}"
fi

rclone copyto "$DIST_PACK_DIR/manifest.json" "$R2_REMOTE/manifest.json" \
  --header-upload "Cache-Control: public, max-age=60, must-revalidate" \
  "${RCLONE_COMMON[@]}"

# ---------------------------------------------------------------------------
# Step 5 — Verify Deployment
# ---------------------------------------------------------------------------
log "Step 5/5: Verifying CDN endpoint ${CDN_BASE_URL}/manifest.json..."
HTTP_HEADERS="$(curl -sI "${CDN_BASE_URL}/manifest.json" || true)"
STATUS_LINE="$(printf '%s\n' "$HTTP_HEADERS" | head -n 1 | tr -d '\r')"
CF_CACHE="$(printf '%s\n' "$HTTP_HEADERS" | grep -i '^cf-cache-status:' | head -n 1 | tr -d '\r' || true)"
log "CDN response: ${STATUS_LINE:-no response}${CF_CACHE:+ ($CF_CACHE)}"
log "Note: manifest.json uses Cache-Control max-age=60; CDN edge may serve the previous version for up to 60s."

if [[ "$DRY_RUN" == false ]]; then
  if ! grep -qE '^HTTP/(1\.[01]|2) 200' <<<"$STATUS_LINE"; then
    die "Expected HTTP 200 from ${CDN_BASE_URL}/manifest.json, got: ${STATUS_LINE:-empty}"
  fi
fi

# ---------------------------------------------------------------------------
# Step 6 — Build Dedicated Server Pack
# ---------------------------------------------------------------------------
SERVER_PACK_DIR="${SERVER_PACK_DIR:-$(cd "$LAUNCHER_DIR/.." && pwd)/server-pack}"
if [[ "$SKIP_SERVER_PACK" == false ]]; then
  log "Step 6/6: Building dedicated server pack at $SERVER_PACK_DIR..."
  SERVER_PACK_ARGS=(--source "$STAGING_DIR" --output "$SERVER_PACK_DIR")
  if [[ "$DRY_RUN" == true ]]; then
    SERVER_PACK_ARGS+=(--dry-run)
  fi
  python3 "$SCRIPT_DIR/build-server-pack.py" "${SERVER_PACK_ARGS[@]}"
  SERVER_MOD_COUNT="$(find "$SERVER_PACK_DIR/mods" -maxdepth 1 -type f -name '*.jar' 2>/dev/null | wc -l | tr -d ' ')"
  log "Server pack ready: $SERVER_PACK_DIR ($SERVER_MOD_COUNT mods)"
else
  log "Step 6/6: Skipped server pack build (--skip-server-pack)"
fi

log "Done! packVersion=$VERIFIED_VERSION, totalFiles=$FILE_COUNT, serverPack=$SERVER_PACK_DIR"
