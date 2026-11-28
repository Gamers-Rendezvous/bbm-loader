# Better Bot Maker - loader

Host your own Better Bot Maker (BBM) Discord bot on any Linux server or bot host.

**Proprietary software. All rights reserved.** BBM is not open source. This repository holds only the small
**loader** and install files. It contains **no Better Bot Maker app code**. See [LICENSE](LICENSE).

## What the loader does
Every time it starts, the loader:
1. asks the Better Bot Maker server (`cdn.make-a-bot.app`, backup `cdn.zgnet.xyz`, nothing else) for the newest release for your CPU;
2. downloads it into your data folder and keeps it **only if** its sha256 and Ed25519 signature check out against the
   publisher key built into `loader.js`. Older versions are refused. If anything fails, the last good version keeps running;
3. checks the stored release again and starts it with your settings.

"Update now" in the web panel, or a restart, installs the newest checked release.

## What you need
| | |
|---|---|
| System | Linux, x64 or arm64, with glibc (Ubuntu, Debian, most bot hosts). Not Alpine. Not Windows/macOS (use the desktop app there). |
| Node.js | **20 or newer. 22 or 24 recommended.** 18 is end-of-life and not tested; older versions are refused. |
| Memory (RAM) | **512 MB minimum** for a small bot, **1 GB recommended**. 256 MB plans are too small. |
| Disk | 500 MB minimum, 1 GB recommended. |
| Network | Outbound HTTPS. No inbound port is needed unless you want to open the web panel directly. |
| Storage | A folder that **survives restarts and redeploys**. Your bot settings and token live there. |

Typical memory use, measured: loader about 45 MB (briefly about 190 MB while it checks and unpacks a release at start),
web panel 110-150 MB, bot 120-150 MB for a small server. Total about 300-350 MB, with peaks around 450 MB.

## Option 1 - Bot hosts with a "Node.js" server type (Pterodactyl / Pelican panels)
Most Discord bot hosts (for example SparkedHost, Bot-Hosting.net, PebbleHost) let you make a plain **Node.js** server.
Names of the settings differ a little per host.

1. Create a server of type **Node.js** (sometimes "Discord.js" or "Node.js generic"). Pick at least **512 MB** RAM, 1 GB is better.
2. In **Startup**, set the **Node version / Docker image** to **Node.js 22** or **24** (20 also works).
3. Get the files on the server, one of these ways:
   - **Git**: set **Git Repo Address** to `https://github.com/gamers-rendezvous/bbm-loader` (branch `main`), then
     **Reinstall** the server so it downloads them. Turn **Auto Update** on if your host has it.
   - **Upload**: download this repository as a ZIP, upload it in the **File Manager** (or SFTP), and unzip it so
     `loader.js` sits in the main folder (`/home/container`).
4. Set the **main file / startup file** (often called `BOT_JS_FILE` or "Main File") to `loader.js`.
   If your host asks for a start command instead, use `node loader.js` (or `npm start`).
5. Leave "additional node packages" empty. The loader needs no packages.
6. Press **Start**. The console shows the first download (about 50 MB), then the **access code** and the web panel address.
   The panel uses the server's port (`SERVER_PORT`) automatically. Open `http://<your server address>:<port>` and enter the
   access code, then your bot's Client ID and token.

**Where your data is:** `/home/container/.local/share/bbm` (bot data and the downloaded releases). It survives restarts.
If your host lets you add variables, you can set `BBM_DATA_DIR` to `/home/container/data` instead, before the first start.
Use the panel's **Backups** to keep a copy. Don't press "Reinstall" with a file wipe unless you have a backup.

**No web access?** Some hosts give you only one port, or none. Add the variable `BBM_RELAY=1` if your host allows it: the
console then shows a private `https://<id>.make-a-bot.app/` address for your panel (the access code is still required).

## Option 2 - Any Linux server or VPS (one line)
Works on Oracle Cloud (free; step by step: [docs/oracle-always-free.md](docs/oracle-always-free.md)), DigitalOcean, Hetzner, OVH, Vultr, Linode, Google Cloud, a Raspberry Pi 4/5 with a 64-bit OS, an old PC.
Needs Ubuntu 22.04 / 24.04 or Debian 12 (or similar, with systemd), x64 or arm64. Log in over SSH and paste:

```sh
sudo apt-get install -y git && git clone https://github.com/gamers-rendezvous/bbm-loader && sudo bash bbm-loader/install.sh --relay
```

That one command is all: it waits for the first start (about 50 MB, a few minutes) and then prints your **link** and
**access code** in a box. Open the link (a phone works), type the code, then enter your bot's Client ID and token.
If the publisher gave you a claim code, add `--claim <code>` after `--relay`.

It installs its own Node.js 24 (official build, checksum-checked) in `/opt/bbm-node`, the loader in `/opt/bbm-loader`,
a `bbm` system user and the `bbm` service. With `--relay` your panel gets a private `https://<id>.make-a-bot.app/`
address, so you do not need to open any port. Leave out `--relay` to keep the panel on `127.0.0.1:8787` only and use an
SSH tunnel (`ssh -L 8787:127.0.0.1:8787 <user>@<server>`, then open `http://127.0.0.1:8787`).

- Check the log once: `sudo journalctl -u bbm -n 30 --no-pager` (live: `-f`; close the session to stop it, the bot keeps running)
- Lost the box? Link: `sudo bbm relay status`. Access code: `sudo bbm code` (new code: `sudo bbm code --regenerate`)
- Settings: `/etc/bbm/bbm.env`, then `sudo systemctl restart bbm`
- On a fresh `--relay` install the installer also turns on "owner login over the relay" (the relay otherwise refuses the owner code). Turn it off with `sudo bbm relay owner-login off` (you can then only sign in with one-time pairing links).
- Turn remote access (relay) off for good: `--relay` writes `BBM_RELAY=1` into `/etc/bbm/bbm.env` and it is applied on EVERY start, so delete that line and run `sudo systemctl restart bbm`
- Data: `/var/lib/bbm` (back this folder up)
- Update the loader: `cd bbm-loader && git pull && sudo bash install.sh` (the app itself updates from the panel)
- Remove: `sudo systemctl disable --now bbm && sudo rm -rf /etc/systemd/system/bbm.service /usr/local/bin/bbm /opt/bbm-loader /opt/bbm-node`
  (bot data stays in `/var/lib/bbm` and settings in `/etc/bbm` until you delete them)

## Option 3 - Docker / Docker Compose
Image: `ghcr.io/gamers-rendezvous/bbm-loader:1` (node 24 + this loader, nothing else). Use the
[`docker-compose.yml`](docker-compose.yml) here:

```sh
docker compose up -d
docker compose logs -f        # first start downloads the app, then shows the access code
docker compose exec bbm bbm code
```

Data lives in the `bbm-data` volume (mounted at `/data`). Works the same in Portainer, Coolify, Dokploy, CasaOS,
Synology Container Manager and similar tools: paste the compose file.

## Option 4 - App platforms (Railway, Render, Fly.io, Northflank, Koyeb ...)
Deploy the **image** `ghcr.io/gamers-rendezvous/bbm-loader:1`. Rules for every platform:
- A **persistent volume mounted at `/data` is required.** Without one, your bot is reset on every deploy.
- Run **one** copy only (one replica). Two copies on one bot token fight each other.
- It must stay **always on**. Plans that sleep or scale to zero (Render free, Koyeb scale-to-zero) disconnect your bot.
- The panel port follows the platform's `PORT` automatically. A public URL to the panel is protected by the access
  code; keep that code private.
- If the platform starts containers as **root** (volumes are often root-owned), set `BBM_RUN_UID=10001` and
  `BBM_RUN_GID=10001`: the loader gives `/data` to that user and drops root before it does anything else.

| Platform | Notes |
|---|---|
| Railway | Template / Docker image service, volume at `/data`, variable `RAILWAY_RUN_UID=0` (the loader then drops to uid 10001). Needs the Hobby plan for 24/7. |
| Render | Docker image web service + a **disk** at `/data` (paid instance types only; the free type sleeps and has no disk). |
| Fly.io | `fly launch --image ghcr.io/gamers-rendezvous/bbm-loader:1`, add a volume mounted at `/data`, keep 1 machine always running. Not tested yet. |
| Northflank | Deployment from the image, add a volume at `/data`, 1 instance. Not tested yet. |

Running the loader from this repository on a platform's own Node.js runtime (no Docker) also works, as long as the
platform gives you a persistent folder: set `BBM_DATA_DIR` to that folder and the start command to `npm start`.

## Settings (environment variables)
| Variable | Default | Meaning |
|---|---|---|
| `BBM_DATA_DIR` | `/data` if it exists, else `~/.local/share/bbm` | Bot data **and** downloaded releases. Must survive restarts. |
| `BBM_PORT` / `PORT` / `SERVER_PORT` | 8787 | Web panel port (first one set wins, in that order). |
| `BBM_BIND` | `0.0.0.0` in containers, `127.0.0.1` on a plain server | Address the panel listens on. |
| `BBM_RELAY` | (empty) | `1` = turn on the private make-a-bot.app panel address. It is switched back on at EVERY start, so to turn it off for good, remove `BBM_RELAY` (the line in `/etc/bbm/bbm.env`) and restart. |
| `BBM_RUN_UID` / `BBM_RUN_GID` | (empty; 10001 in the image) | User to switch to when started as root. |
| `BBM_ALLOW_ROOT` | (empty) | `1` = allow running as root. Not advised. |
| `BBM_CLAIM_CODE` | (empty) | Only if the publisher gave you a claim code. |
| `BBM_LOADER_OFFLINE` | (empty) | `1` = never contact the server; run the last good version. |
| `BBM_LOADER_ALLOW_DOWNGRADE` | (empty) | `1` = accept an older signed version (only when told to). |

Never put your bot token in a public place (this repository, a public variable, a screenshot). Enter it in the web panel:
it is stored encrypted in your data folder.

## Problems
- **"Node.js ... is too old"**: change the Node version in your host's Startup settings to 22 or 24.
- **"refusing to run as root"**: set `BBM_RUN_UID=10001` and `BBM_RUN_GID=10001`, or run as a normal user.
- **"unsupported platform"**: the loader runs on Linux x64/arm64 only. On Windows or macOS, use the desktop app.
- **"no verified Better Bot Maker release is available yet"**: the server could not download a release. Check that your
  host allows outbound HTTPS, then restart. It retries on every start.
- **The panel does not open on a bot host**: add the variable `BBM_BIND=0.0.0.0` (or use `BBM_RELAY=1`).
- **The bot restarts with "out of memory"**: give it more RAM (1 GB).
- Help: https://make-a-bot.app
