# Run Better Bot Maker free on Oracle Cloud (Always Free)

Oracle Cloud gives every account small servers that stay free. You can set everything up from a phone.
Time: about 20 minutes. Cost: $0 (Oracle asks for a card at sign-up to check you are a real person).

Facts checked on 2026-11-27 on Oracle's Always Free page
(docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm). Oracle can change them.

## What you need
- A phone or computer with a web browser.
- An SSH app: **Termius** (iPhone and Android, free) or the terminal on a computer.
- Your Discord bot's **Client ID** and **token** (Discord Developer Portal), ready for the last step.

## 1. Sign up
1. Go to **oracle.com/cloud/free** and tap **Start for free**.
2. Fill in the form. Pick your **Home Region** carefully: you cannot change it later, and free servers can only be made there.
   A region near you is fine. Very busy regions often have no free Arm servers left (see step 2 tip).
3. Add the card when asked. Always Free servers do not cost anything.

## 2. Pick the server size
In the Oracle menu: **Compute -> Instances -> Create instance**. Under **Image and shape**, tap **Edit**:

| Choice | Shape | Good for |
|---|---|---|
| **Best** | **Ampere (Arm) VM.Standard.A1.Flex**, set **1 OCPU and 2 GB memory** | One bot, lots of room. Arm works fine with Better Bot Maker. |
| OK | **VM.Standard.E2.1.Micro** (AMD, 1 GB memory, very slow CPU) | Use if no Arm capacity. Add swap (step 6). |

Why only 2 GB on Arm when more is free? Oracle reclaims **idle** free servers (see "Keep it from being reclaimed").
On Arm, a server counts as idle when memory use stays under 20 %. With 2 GB, the bot plus Ubuntu use about 35 %.

**"Out of capacity" error?** It is common on Arm. Try another **Availability Domain** (AD-1/2/3) on the same page,
try again later (early morning often works), or use the E2.1.Micro shape instead.

## 3. Image, network, key
1. **Image**: tap **Change image** -> **Ubuntu** -> **Canonical Ubuntu 24.04** (22.04 also works). Oracle picks the Arm
   or AMD build to match the shape.
2. **Networking**: keep the defaults (a new public subnet, **Assign a public IPv4 address** on). You do **not** need to
   open any ports: the panel is reached through a private make-a-bot.app address.
3. **Add SSH keys**: choose **Generate a key pair for me** and tap **Save private key**. Keep that file safe: it is the
   only way into the server.
   - **Phone (Termius)**: open Termius -> **Keychain** -> **Import key** -> pick the saved `.key` file.
   - **Computer**: keep the file somewhere private (on Mac/Linux run `chmod 600 <file>` on it).
4. Tap **Create**. Wait until the status is **Running**, then copy the **Public IP address** from the instance page.

## 4. Log in
- **Termius**: **Hosts -> New host**. Address = the public IP, username = `ubuntu`, key = the one you imported. Connect.
- **Computer**: `ssh -i <your-key-file> ubuntu@<public-ip>`

## 5. Install Better Bot Maker (one line)
Paste this and press Enter:

```sh
sudo apt-get update && sudo apt-get install -y git && git clone https://github.com/gamers-rendezvous/bbm-loader && sudo bash bbm-loader/install.sh --relay
```

It installs Node.js and the Better Bot Maker loader, then starts the bot service. The first start downloads the app
(about 50 MB). Then watch the log:

```sh
sudo journalctl -u bbm -f
```

Wait for two lines: `remote access (relay): https://....make-a-bot.app/` (your private panel address) and
`starting Better Bot Maker`. Press **Ctrl+C** to stop watching (in Termius: the **Ctrl** key in the bar above the keyboard).
(Missed the address? `sudo bbm relay status` shows it again.) Show your access code:

```sh
sudo bbm code
```

Open the `https://....make-a-bot.app/` address in your phone's browser, type the access code, then enter your bot's
**Client ID** and **token**. Done: the bot is online.

## 6. Only for the E2.1.Micro (1 GB) shape: add swap
Gives the bot room during updates so it does not run out of memory:

```sh
sudo fallocate -l 1G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile && echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

## Where your data lives
- Bot data (settings, plugin data, encrypted token): `/var/lib/bbm`
- Settings file: `/etc/bbm/bbm.env` (after editing: `sudo systemctl restart bbm`)
- Backup: in Oracle, **Block Storage -> Boot volumes -> your volume -> Create backup** (free tier includes a few backups),
  or copy `/var/lib/bbm` somewhere safe.

## Keep it from being reclaimed (important)
Oracle says it may **reclaim (stop) idle Always Free servers**. A server counts as idle when, over 7 days, all of these are
true: CPU use (95th percentile) under 20 %, network use under 20 %, and, on Arm only, memory use under 20 %.
A Discord bot uses little CPU and network, so:
- On **Arm**, keep the memory small (**2 GB**, as in step 2) so memory use stays over 20 %.
- On **E2.1.Micro** there is no memory rule, so a quiet bot can be marked idle. If Oracle emails you that the server
  was stopped, start it again from the Instances page; your data stays on the boot volume.
- Upgrading the account to **Pay As You Go** keeps Always Free servers free and, per Oracle, the idle rule then no
  longer applies. Check Oracle's page before relying on it; set a budget alert if you do this.

## Everyday commands
| What | Command |
|---|---|
| Is it running? | `systemctl status bbm` |
| Live log | `sudo journalctl -u bbm -f` |
| Access code (new one) | `sudo bbm code --regenerate` |
| Restart | `sudo systemctl restart bbm` |
| Update the loader | `cd bbm-loader && git pull && sudo bash install.sh` (the app itself updates from the panel) |
| Panel without the relay | leave out `--relay`, then on a computer: `ssh -i <key> -L 8787:127.0.0.1:8787 ubuntu@<ip>` and open `http://127.0.0.1:8787` |
