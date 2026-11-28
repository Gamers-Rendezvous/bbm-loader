#!/usr/bin/env bash
# Better Bot Maker - install the LOADER on a Linux server (any VPS / cloud VM / home box).
# Proprietary - All rights reserved (see LICENSE).
#
# Contains no app code. It installs:
#   - Node.js 24 (official nodejs.org build, sha256-checked) in /opt/bbm-node (private: it
#     does not touch any other Node on the machine);
#   - the loader (loader.js + lib/) in /opt/bbm-loader, owned by root, read-only to the bot;
#   - the unprivileged system user `bbm`, data in /var/lib/bbm (bot data + verified releases);
#   - /etc/bbm/bbm.env (settings; never overwritten), the systemd service `bbm`, and the
#     `bbm` command (e.g. `sudo bbm code`).
# On start the loader downloads the official release, checks its sha256 + Ed25519 signature
# and runs it. By default the web panel listens on 127.0.0.1 only (no open ports): reach it
# with an SSH tunnel, or start with --relay to use the make-a-bot.app relay address.
# NOTE: --relay writes BBM_RELAY=1 to /etc/bbm/bbm.env, which turns the relay on at EVERY start;
# to turn remote access off for good, delete that line from /etc/bbm/bbm.env and restart.
#
# Supports: x86_64 and arm64 (aarch64), glibc distros with systemd (Ubuntu 22.04/24.04,
# Debian 12, ...). Not Alpine/musl.
#
# Usage (run from the folder that holds this script and loader.js):
#   sudo bash install.sh [--relay] [--claim <code>] [--port <1-65535>]
# Re-run to update the loader and Node.js. Bot data and /etc/bbm/bbm.env are kept.
set -euo pipefail

NODE_MAJOR=24
NODE_DIR=/opt/bbm-node
LOADER_DIR=/opt/bbm-loader
DATA_DIR=/var/lib/bbm
ETC_DIR=/etc/bbm
ENV_FILE=$ETC_DIR/bbm.env
UNIT_PATH=/etc/systemd/system/bbm.service
WRAPPER_PATH=/usr/local/bin/bbm
APP_USER=bbm
PORT=""
RELAY=0
CLAIM=""

die() { echo "error: $*" >&2; exit 1; }

while [ $# -gt 0 ]; do
    case "$1" in
        --port) PORT="${2:-}"; [ -n "$PORT" ] || die "--port needs a value"; shift 2 ;;
        --port=*) PORT="${1#--port=}"; shift ;;
        --relay) RELAY=1; shift ;;
        --claim) CLAIM="${2:-}"; [ -n "$CLAIM" ] || die "--claim needs the claim code"; shift 2 ;;
        --claim=*) CLAIM="${1#--claim=}"; shift ;;
        -h|--help) echo "Usage: sudo bash $0 [--relay] [--claim <code>] [--port <1-65535>]"; echo "  --claim <code> saves your claim code as BBM_CLAIM_CODE in /etc/bbm/bbm.env (only if the publisher gave you one)"; echo "  --relay writes BBM_RELAY=1 to /etc/bbm/bbm.env (relay on at EVERY start; remove that line to turn it off for good)"; exit 0 ;;
        *) die "unknown argument: $1" ;;
    esac
done
if [ -n "$PORT" ]; then
    case "$PORT" in ''|*[!0-9]*) die "--port must be a number" ;; esac
    { [ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ]; } || die "--port must be 1-65535"
fi

if [ -n "$CLAIM" ]; then
    case "$CLAIM" in *[!A-Za-z0-9._-]*|-*) die "the claim code looks wrong: use only the code itself (letters, numbers, dashes), with no spaces or quotes" ;; esac
    [ "${#CLAIM}" -ge 6 ] && [ "${#CLAIM}" -le 128 ] || die "the claim code looks wrong (too short or too long)"
fi

[ "$(id -u)" -eq 0 ] || die "run this as root: sudo bash $0"
[ "$(uname -s)" = "Linux" ] || die "Linux only"
case "$(uname -m)" in
    x86_64|amd64) ARCH=x64 ;;
    aarch64|arm64) ARCH=arm64 ;;
    *) die "unsupported CPU $(uname -m) (x86_64 or arm64 only)" ;;
esac
LDD_OUT="$(ldd --version 2>&1 || true)" # musl's ldd exits non-zero, so test the text, not the status
case "$LDD_OUT" in *musl*|*MUSL*) die "this system uses musl (Alpine); use a glibc distro such as Ubuntu or Debian" ;; esac
{ command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; } || die "systemd is required (or use the Docker image)"

# The loader files: next to this script (public loader repo) or in ./loader (deploy kit).
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -f "$SCRIPT_DIR/loader.js" ]; then SRC="$SCRIPT_DIR"
elif [ -f "$SCRIPT_DIR/loader/loader.js" ]; then SRC="$SCRIPT_DIR/loader"
else die "loader.js not found next to this script. Download the whole loader folder (git clone), then run it from there."
fi
[ -f "$SRC/lib/tarball.js" ] && [ -f "$SRC/lib/privdrop.js" ] || die "loader files are incomplete in $SRC"

# Refuse to replace a from-source install (deploy/install.sh), which uses the same names.
if [ -f "$UNIT_PATH" ] && grep -q "/opt/bbm/headless/server.js" "$UNIT_PATH"; then
    die "a from-source install of Better Bot Maker is already here ($UNIT_PATH). Stop and remove it first."
fi

# --- tools --------------------------------------------------------------------
need=""
for t in curl tar gzip sha256sum; do command -v "$t" >/dev/null 2>&1 || need="$need $t"; done
if [ -n "$need" ]; then
    if command -v apt-get >/dev/null 2>&1; then
        echo "Installing:$need"
        apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl ca-certificates tar gzip coreutils >/dev/null
    else
        die "please install:$need"
    fi
fi

# --- Node.js (official build, checked against nodejs.org's SHASUMS256.txt) -----------
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fetch() { curl --proto '=https' --tlsv1.2 -fsSL --retry 3 --connect-timeout 20 "$@"; }
BASE="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
fetch "$BASE/SHASUMS256.txt" -o "$TMP/SHASUMS256.txt" || die "could not reach nodejs.org (outbound HTTPS is needed)"
LINE="$(grep -E "  node-v${NODE_MAJOR}\.[0-9]+\.[0-9]+-linux-${ARCH}\.tar\.gz\$" "$TMP/SHASUMS256.txt" | head -n 1 || true)"
[ -n "$LINE" ] || die "no Node.js $NODE_MAJOR build for linux-$ARCH listed on nodejs.org"
NODE_SHA="${LINE%% *}"
NODE_FILE="${LINE##* }"
NODE_VER="${NODE_FILE#node-}"; NODE_VER="${NODE_VER%-linux-*}"
if [ -x "$NODE_DIR/bin/node" ] && [ "$("$NODE_DIR/bin/node" -v 2>/dev/null || true)" = "$NODE_VER" ]; then
    echo "Node.js $NODE_VER already installed in $NODE_DIR"
else
    echo "Downloading Node.js $NODE_VER (linux-$ARCH) ..."
    fetch "$BASE/$NODE_FILE" -o "$TMP/$NODE_FILE" || die "Node.js download failed"
    echo "$NODE_SHA  $TMP/$NODE_FILE" | sha256sum -c --status - || die "Node.js download failed its sha256 check"
    rm -rf "$NODE_DIR.new"
    mkdir -p "$NODE_DIR.new"
    tar -xzf "$TMP/$NODE_FILE" -C "$NODE_DIR.new" --strip-components=1 --no-same-owner
    "$NODE_DIR.new/bin/node" -v >/dev/null || die "the downloaded Node.js does not run on this machine"
    rm -rf "$NODE_DIR.old"
    if [ -d "$NODE_DIR" ]; then mv "$NODE_DIR" "$NODE_DIR.old"; fi
    mv "$NODE_DIR.new" "$NODE_DIR"
    rm -rf "$NODE_DIR.old"
    chown -R root:root "$NODE_DIR"
    chmod -R a+rX,go-w "$NODE_DIR"
fi
NODE_BIN="$NODE_DIR/bin/node"

# --- loader files ------------------------------------------------------------------
echo "Installing the loader to $LOADER_DIR ..."
rm -rf "$LOADER_DIR.new"
mkdir -p "$LOADER_DIR.new/lib"
cp "$SRC/loader.js" "$SRC/healthcheck.js" "$SRC/package.json" "$SRC/LICENSE" "$LOADER_DIR.new/"
cp "$SRC/lib/tarball.js" "$SRC/lib/privdrop.js" "$LOADER_DIR.new/lib/"
chown -R root:root "$LOADER_DIR.new"
chmod -R a+rX,go-w "$LOADER_DIR.new"
"$NODE_BIN" "$LOADER_DIR.new/loader.js" self-test || die "loader self-test failed"
rm -rf "$LOADER_DIR.old"
if [ -d "$LOADER_DIR" ]; then mv "$LOADER_DIR" "$LOADER_DIR.old"; fi
mv "$LOADER_DIR.new" "$LOADER_DIR"
rm -rf "$LOADER_DIR.old"

# --- user + data ---------------------------------------------------------------------
getent group "$APP_USER" >/dev/null 2>&1 || groupadd --system "$APP_USER"
if ! id -u "$APP_USER" >/dev/null 2>&1; then
    useradd --system --gid "$APP_USER" --home-dir "$DATA_DIR" --no-create-home --shell /usr/sbin/nologin \
        --comment "Better Bot Maker" "$APP_USER"
fi
mkdir -p "$DATA_DIR"
chown "$APP_USER:$APP_USER" "$DATA_DIR"
chmod 0700 "$DATA_DIR"

# --- settings (never overwritten) ------------------------------------------------------
mkdir -p "$ETC_DIR"
FRESH=0
if [ ! -f "$ENV_FILE" ]; then
    FRESH=1
    if [ -f "$SCRIPT_DIR/bbm.env.example" ]; then
        install -o root -g "$APP_USER" -m 0640 "$SCRIPT_DIR/bbm.env.example" "$ENV_FILE"
    else
        install -o root -g "$APP_USER" -m 0640 /dev/null "$ENV_FILE"
        echo "# Better Bot Maker settings. After editing: sudo systemctl restart bbm" > "$ENV_FILE"
    fi
    echo "Created $ENV_FILE"
fi
setvar() { # setvar NAME VALUE: drop old (active or commented) lines, append one
    sed -i -E "/^[[:space:]]*#?[[:space:]]*$1=/d" "$ENV_FILE"
    printf '%s=%s\n' "$1" "$2" >> "$ENV_FILE"
}
[ -z "$PORT" ] || setvar BBM_PORT "$PORT"
[ "$RELAY" -ne 1 ] || setvar BBM_RELAY 1
if [ -n "$CLAIM" ]; then
    setvar BBM_CLAIM_CODE "$CLAIM"  # never echoed
    # A pasted bare code on its own line would break the file: drop it (grep exits 1 when nothing is left).
    CLAIM_TMP="$(mktemp)"
    grep -vxF -- "$CLAIM" "$ENV_FILE" > "$CLAIM_TMP" || true
    cat "$CLAIM_TMP" > "$ENV_FILE"   # cat keeps the file's owner and permissions
    rm -f "$CLAIM_TMP"
fi

# --- service -------------------------------------------------------------------------
cat > "$UNIT_PATH" <<EOF
# Better Bot Maker (loader). Written by install.sh - re-running it rewrites this file.
[Unit]
Description=Better Bot Maker
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$APP_USER
Group=$APP_USER
WorkingDirectory=$DATA_DIR
Environment=NODE_ENV=production
EnvironmentFile=-$ENV_FILE
Environment=BBM_DATA_DIR=$DATA_DIR
ExecStart=$NODE_BIN $LOADER_DIR/loader.js
Restart=always
RestartSec=5
StateDirectory=bbm
StateDirectoryMode=0700
TimeoutStopSec=20
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
RestrictNamespaces=yes
LockPersonality=yes
ReadWritePaths=$DATA_DIR
UMask=0077

[Install]
WantedBy=multi-user.target
EOF
chmod 0644 "$UNIT_PATH"

cat > "$WRAPPER_PATH" <<EOF
#!/usr/bin/env bash
# Better Bot Maker command line (e.g. 'sudo bbm code'). Written by install.sh.
if [ -r "$ENV_FILE" ]; then
    BAD_LINE="\$(grep -nEv '^[[:space:]]*(#.*)?\$|^[[:space:]]*[A-Za-z_][A-Za-z0-9_]*=' "$ENV_FILE" | head -n 1 | cut -d: -f1)"
    if [ -n "\$BAD_LINE" ]; then
        echo "warning: line \$BAD_LINE of $ENV_FILE is not NAME=value (a pasted code needs BBM_CLAIM_CODE= in front); ignoring that file for this command." >&2
    else
        set -a; . "$ENV_FILE"; set +a
    fi
fi
exec sudo -u $APP_USER env BBM_DATA_DIR=$DATA_DIR BBM_PORT="\${BBM_PORT:-8787}" $NODE_BIN $LOADER_DIR/loader.js cli "\$@"
EOF
chmod 0755 "$WRAPPER_PATH"

systemctl daemon-reload
systemctl enable bbm >/dev/null 2>&1
SINCE="$(date '+%Y-%m-%d %H:%M:%S')"
systemctl restart bbm

# --- wait for the bot to come up, then print everything the owner needs -----------------
# The first start downloads the app (about 50 MB), so this can take a few minutes.
blog() { journalctl -u bbm --since "$SINCE" --no-pager -o cat 2>/dev/null || true; }
echo
echo "Starting Better Bot Maker. The first start downloads the app (about 50 MB) - please wait, do not close this window ..."
RELAY_URL=""
STARTED=0
NEED_CLAIM=0
STOPPED=0
i=0
while [ "$i" -lt 100 ]; do
    LOG="$(blog)"
    RELAY_URL="$(printf '%s\n' "$LOG" | sed -n 's/.*remote access (relay): \(https:\/\/[A-Za-z0-9.-]*\).*/\1/p' | tail -n 1)"
    case "$LOG" in *"starting Better Bot Maker"*) STARTED=1 ;; esac
    case "$LOG" in *"requires a claim code"*) NEED_CLAIM=1; break ;; esac
    if [ "$RELAY" -eq 1 ]; then [ -z "$RELAY_URL" ] || break; else [ "$STARTED" -ne 1 ] || { sleep 3; break; }; fi
    if ! systemctl is-active --quiet bbm && [ "$i" -ge 3 ]; then STOPPED=1; break; fi
    i=$((i + 1)); sleep 3
done
# Relay mode: the bot is up but the web link can take a little longer - wait up to ~60 s more for it.
if [ "$RELAY" -eq 1 ] && [ "$STARTED" -eq 1 ] && [ -z "$RELAY_URL" ] && [ "$STOPPED" -ne 1 ] && [ "$NEED_CLAIM" -ne 1 ]; then
    j=0
    while [ "$j" -lt 20 ]; do
        RELAY_URL="$(blog | sed -n 's/.*remote access (relay): \(https:\/\/[A-Za-z0-9.-]*\).*/\1/p' | tail -n 1)"
        [ -z "$RELAY_URL" ] || break
        systemctl is-active --quiet bbm || { STOPPED=1; break; }
        j=$((j + 1)); sleep 3
    done
fi

ACCESS_CODE=""
if [ "$STARTED" -eq 1 ] || [ -n "$RELAY_URL" ]; then
    # (Owner login over the relay is switched on by the bot itself on its first relay start.)
    ACCESS_CODE="$("$WRAPPER_PATH" code 2>/dev/null | sed -n 's/^Access code: *//p' | head -n 1 || true)"
fi

echo
if [ -n "$ACCESS_CODE" ] && { [ "$RELAY" -ne 1 ] || [ -n "$RELAY_URL" ]; }; then
    echo "=============================================================="
    echo "  Better Bot Maker is running."
    echo
    if [ "$RELAY" -eq 1 ]; then
        echo "  1. Open this link (works on your phone too):"
        echo "       $RELAY_URL/"
        echo "  2. Type this access code:   $ACCESS_CODE"
        echo "  3. Enter your bot's Client ID and token. Done."
        if [ "$FRESH" -ne 1 ]; then
            echo
            echo "  (If the page says the access code can't be used over the relay, run once: sudo bbm relay owner-login on)"
        fi
    else
        echo "  Panel (on this server): http://127.0.0.1:${PORT:-8787}"
        echo "  Access code:            $ACCESS_CODE"
        echo "  Reach it from your computer with an SSH tunnel, or re-run this install with --relay for a private web link."
    fi
    echo "=============================================================="
else
    if [ "$NEED_CLAIM" -eq 1 ]; then
        echo "This backend needs a claim code from the publisher. Run the install again with:  sudo bash bbm-loader/install.sh --relay --claim <your-code>"
    elif [ "$RELAY" -eq 1 ] && [ -n "$ACCESS_CODE" ] && [ -z "$RELAY_URL" ] && [ "$STOPPED" -ne 1 ]; then
        echo "=============================================================="
        echo "  Better Bot Maker is running, but the web link isn't ready yet:  sudo bbm relay status"
        echo "  Access code:   $ACCESS_CODE"
        echo "=============================================================="
    else
        if [ "$STOPPED" -eq 1 ]; then
            echo "It stopped - here is why:"
            journalctl -u bbm -n 15 --no-pager -o cat 2>/dev/null || true
        fi
        echo "The bot has not finished starting yet. Give it a minute, then run:  sudo bbm code"
        echo "To check what it is doing once:  sudo journalctl -u bbm -n 30 --no-pager"
        [ "$RELAY" -ne 1 ] || echo "Your web link will be shown by:  sudo bbm relay status"
    fi
fi
echo
echo "  Settings:  $ENV_FILE  (then: sudo systemctl restart bbm)"
echo "  Bot data:  $DATA_DIR"
