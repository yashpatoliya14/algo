# VPS Command Reference — Supertrend Bot

A copy-paste reference for running this bot on a Linux VPS (Ubuntu/Debian) from the provider's web console.

| Thing | Value in this project |
|---|---|
| App folder on the VPS | `~/algo` |
| pm2 app name | `supertrend-bot` |
| pm2 config | `ecosystem.config.cjs` |
| Deploy script | `deploy.sh` |
| Secrets (never in git) | `~/algo/.env` |
| Bot state / open position | `~/algo/data/state.json` |
| Kill switch (blocks new trades) | `~/algo/KILL_SWITCH` |
| pm2 log files | `~/.pm2/logs/supertrend-bot-out.log`, `~/.pm2/logs/supertrend-bot-error.log` |

---

## 1. The commands you will use most

```bash
# Deploy the code you just pushed to GitHub
cd ~/algo && bash deploy.sh

# Is the bot running?
pm2 status

# Live logs (Ctrl+C to exit; the bot keeps running)
pm2 logs supertrend-bot

# Last 200 log lines, then exit
pm2 logs supertrend-bot --lines 200 --nostream

# Restart after editing .env
pm2 restart supertrend-bot

# Stop opening new trades (open positions are still managed)
touch ~/algo/KILL_SWITCH
# Allow new trades again
rm ~/algo/KILL_SWITCH
```

---

## 2. Deploy workflow (every time you change code)

### On your PC (Windows, VS Code terminal)

```bash
git status                         # what changed
npm run typecheck && npm test      # check before pushing
git add .
git commit -m "describe the change"
git push origin main
```

### On the VPS (web console)

```bash
cd ~/algo && bash deploy.sh
```

`deploy.sh` does all of this for you:

1. Fetches `origin/main` and resets to it (`.env` and `data/` are kept)
2. `npm ci` → typecheck → unit tests
3. Read-only Delta connection test
4. `pm2 startOrReload` → waits 15s → checks the bot is online
5. If anything fails: **rolls back to the previous commit automatically**

### deploy.sh options

```bash
FORCE_RESTART=1 bash deploy.sh          # restart even if no new commit
SKIP_TESTS=1 bash deploy.sh             # skip typecheck + tests (not recommended)
SKIP_CONNECTION_TEST=1 bash deploy.sh   # skip the Delta connection check
BRANCH=dev bash deploy.sh               # deploy another branch
```

### Deploying by hand (what deploy.sh does, step by step)

Use this if `deploy.sh` itself is broken.

```bash
cd ~/algo
git fetch origin main
git reset --hard origin/main      # .env and data/ are git-ignored, so they stay
npm ci --no-audit --no-fund
npm run typecheck
npm test
pm2 startOrReload ecosystem.config.cjs --update-env
pm2 save
pm2 status
pm2 logs supertrend-bot --lines 30 --nostream
```

---

## 3. First-time VPS setup (run once)

```bash
# 1. Update the system and install basics
sudo apt update && sudo apt upgrade -y
sudo apt install -y git curl nano build-essential

# 2. Install Node.js 22 (LTS)
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
node -v && npm -v

# 3. Install pm2
sudo npm install -g pm2

# 4. Make sure the clock is synced (Delta rejects signed requests if the clock is > ~5s off)
timedatectl status                  # look for "System clock synchronized: yes"
sudo timedatectl set-ntp true

# 5. Get the code
git clone https://github.com/yashpatoliya14/algo.git ~/algo
cd ~/algo

# 6. Create .env and fill in your keys
cp .env.example .env
nano .env                           # Ctrl+O, Enter = save · Ctrl+X = exit
chmod 600 .env

# 7. Check the connection (places no orders)
npm ci
npm run test:connection

# 8. First deploy
bash deploy.sh

# 9. Start the bot automatically after a reboot
pm2 startup                         # copy and run the command it prints
pm2 save

# 10. Keep log files from filling the disk
pm2 install pm2-logrotate
pm2 set pm2-logrotate:max_size 10M
pm2 set pm2-logrotate:retain 14
```

### If the repo is private: letting the VPS pull from GitHub

**Option A: personal access token (simplest)**

1. GitHub → Settings → Developer settings → Personal access tokens → Fine-grained → read-only access to `Contents` of the `algo` repo.
2. On the VPS:

```bash
git config --global credential.helper store
cd ~/algo && git pull               # username = your GitHub username, password = the token
```

The token is saved in plain text in `~/.git-credentials`, so pull works without asking from now on.

**Option B: deploy key (read-only SSH key for this one repo)**

```bash
ssh-keygen -t ed25519 -f ~/.ssh/algo_deploy -N "" -C "algo-vps"
cat ~/.ssh/algo_deploy.pub          # copy this
# GitHub repo → Settings → Deploy keys → Add deploy key → paste (leave "write access" OFF)

cat >> ~/.ssh/config <<'EOF'
Host github.com
  IdentityFile ~/.ssh/algo_deploy
  IdentitiesOnly yes
EOF
chmod 600 ~/.ssh/config

ssh -T git@github.com               # answer "yes" once; should greet you
cd ~/algo && git remote set-url origin git@github.com:yashpatoliya14/algo.git
git pull
```

---

## 4. pm2 commands

### Status and info

```bash
pm2 status                          # (same as: pm2 list / pm2 ls)
pm2 describe supertrend-bot         # details: uptime, restarts, log paths, script
pm2 monit                           # live CPU / memory / logs dashboard (q to quit)
pm2 jlist                           # everything as JSON
```

### Start / stop / restart

```bash
pm2 start ecosystem.config.cjs                       # start from the config file
pm2 startOrReload ecosystem.config.cjs --update-env  # start, or reload if running
pm2 restart supertrend-bot                           # stop + start
pm2 reload supertrend-bot                            # graceful restart
pm2 stop supertrend-bot                              # stop (stays in the list)
pm2 delete supertrend-bot                            # stop and remove from the list
pm2 restart supertrend-bot --update-env              # restart and re-read env vars
```

The bot handles SIGINT/SIGTERM: on stop it finishes any order in flight (up to 30s, set by `kill_timeout`), and on start it restores the open position from `data/state.json`.

### Logs

```bash
pm2 logs                                   # all apps, live
pm2 logs supertrend-bot                    # one app, live
pm2 logs supertrend-bot --lines 200        # show 200 old lines, then follow
pm2 logs supertrend-bot --err              # errors only
pm2 logs supertrend-bot --nostream --lines 100   # print and exit
pm2 flush                                  # empty all log files
```

### Boot and saved process list

```bash
pm2 save                    # save the current process list
pm2 resurrect               # bring back the saved list
pm2 startup                 # set pm2 to start at boot (run the printed command)
pm2 unstartup systemd       # undo pm2 startup
```

### pm2 itself

```bash
pm2 -v
sudo npm install -g pm2@latest && pm2 update     # upgrade pm2
pm2 kill                                         # stop pm2 and ALL apps
```

### Starting any Node app with pm2 (without a config file)

```bash
pm2 start app.js --name my-app
pm2 start npm --name my-app -- start                 # runs "npm start"
pm2 start app.js --name my-app --time --max-memory-restart 300M
pm2 save
```

---

## 5. Reading logs (files, search, filter)

```bash
# pm2 log files
ls -lh ~/.pm2/logs/
tail -n 100 ~/.pm2/logs/supertrend-bot-out.log
tail -f ~/.pm2/logs/supertrend-bot-out.log            # follow live (Ctrl+C)
less ~/.pm2/logs/supertrend-bot-out.log               # scroll: Space/b, search: /word, quit: q

# Search
grep -i "error" ~/.pm2/logs/supertrend-bot-out.log | tail -50
grep -i -E "signal|flip" ~/.pm2/logs/supertrend-bot-out.log | tail -20
grep -i -E "open|close|filled" ~/.pm2/logs/supertrend-bot-out.log | tail -20
grep -c "error" ~/.pm2/logs/supertrend-bot-error.log  # count matches
grep "2026-12-09" ~/.pm2/logs/supertrend-bot-out.log  # one day (pm2 adds timestamps)

# Size of the log folder
du -sh ~/.pm2/logs/

# Logs from a systemd service (section 7)
journalctl -u supertrend-bot -f                 # follow
journalctl -u supertrend-bot -n 200 --no-pager  # last 200 lines
journalctl -u supertrend-bot --since "1 hour ago"
journalctl -u supertrend-bot --since today -p err

# System logs
sudo journalctl -xe                  # recent system errors
sudo dmesg | tail -30                # kernel (e.g. out-of-memory kills)
```

---

## 6. Git commands

### Daily use (on your PC)

```bash
git status
git diff                          # unstaged changes
git diff --staged                 # staged changes
git add .                         # stage everything  (or: git add path/to/file)
git commit -m "message"
git push origin main
git pull origin main
git log --oneline -15             # recent commits
git log --oneline --graph --all   # branch graph
git show <sha>                    # what one commit changed
```

### Checking the VPS

```bash
cd ~/algo
git log -1 --oneline              # which commit is deployed
git fetch origin && git status    # is the VPS behind GitHub?
git log --oneline HEAD..origin/main   # commits waiting to be deployed
git status --short                # files changed on the VPS (should be empty)
```

### Undo and rollback

```bash
# Discard local edits to one file
git restore path/to/file

# Unstage a file (keep the edit)
git restore --staged path/to/file

# Undo a bad commit that is already pushed (safe: makes a new commit)
git revert <sha>
git push origin main
# then on the VPS: bash deploy.sh

# Edit the last commit message (only if NOT pushed yet)
git commit --amend -m "new message"

# Emergency rollback ON THE VPS to an older commit
cd ~/algo
git log --oneline -10
git reset --hard <sha>
npm ci --no-audit --no-fund
pm2 reload ecosystem.config.cjs --update-env
# NOTE: the next "bash deploy.sh" deploys origin/main again, so fix it on GitHub with git revert
```

### Stash (put edits aside for a moment)

```bash
git stash            # put edits aside
git stash list
git stash pop        # bring them back
```

### Branches

```bash
git branch                        # list
git switch -c feature-x           # create + switch
git switch main
git merge feature-x
git push -u origin feature-x
git branch -d feature-x           # delete local branch
```

### Settings

```bash
git config --global user.name "Your Name"
git config --global user.email "you@example.com"
git remote -v                     # where origin points
```

---

## 7. systemd service (alternative to pm2)

Use **either** pm2 **or** systemd for the bot, never both, because two running copies would both trade. `deploy.sh` uses pm2. If you switch to systemd, deploy with the steps in 7.4.

### 7.1 Service file for this bot

Find your paths first:

```bash
whoami          # e.g. root or ubuntu
which node      # e.g. /usr/bin/node
echo ~          # e.g. /root or /home/ubuntu
```

Create the file:

```bash
sudo nano /etc/systemd/system/supertrend-bot.service
```

Content (change `User`, `WorkingDirectory` and the node path to match the output above):

```ini
[Unit]
Description=Supertrend covered-option bot (Delta Exchange)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=ubuntu
WorkingDirectory=/home/ubuntu/algo
ExecStart=/usr/bin/node node_modules/tsx/dist/cli.mjs src/index.ts
Environment=NODE_ENV=production
# The bot reads .env itself via dotenv; this line is only needed if it didn't:
# EnvironmentFile=/home/ubuntu/algo/.env

Restart=on-failure
RestartSec=10
# Give the bot time to finish an in-flight order on stop
KillSignal=SIGTERM
TimeoutStopSec=30

StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
```

### 7.2 Service commands

```bash
sudo systemctl daemon-reload                  # after creating/editing any .service file
sudo systemctl enable supertrend-bot          # start at boot
sudo systemctl start supertrend-bot
sudo systemctl enable --now supertrend-bot    # enable + start in one go
sudo systemctl status supertrend-bot          # running? last log lines
sudo systemctl restart supertrend-bot
sudo systemctl stop supertrend-bot
sudo systemctl disable supertrend-bot         # no longer start at boot
systemctl is-active supertrend-bot
systemctl list-units --type=service --state=running
journalctl -u supertrend-bot -f               # logs
```

### 7.3 Switching from pm2 to systemd

```bash
pm2 stop supertrend-bot && pm2 delete supertrend-bot && pm2 save
sudo systemctl enable --now supertrend-bot
```

### 7.4 Deploy script for the systemd setup

Save as `~/deploy-systemd.sh`, then run with `bash ~/deploy-systemd.sh`:

```bash
#!/usr/bin/env bash
set -Eeuo pipefail
cd ~/algo
prev="$(git rev-parse HEAD)"
git fetch origin main
git reset --hard origin/main
echo "Deploying ${prev:0:7} -> $(git rev-parse --short HEAD)"

if ! (npm ci --no-audit --no-fund && npm run typecheck && npm test); then
  echo "Checks failed, rolling back to ${prev:0:7}"
  git reset --hard "$prev"
  npm ci --no-audit --no-fund
  exit 1
fi

sudo systemctl restart supertrend-bot
sleep 15
if systemctl is-active --quiet supertrend-bot; then
  echo "Deployed. Bot is running."
else
  echo "Bot failed to start, rolling back"
  journalctl -u supertrend-bot -n 40 --no-pager
  git reset --hard "$prev"
  npm ci --no-audit --no-fund
  sudo systemctl restart supertrend-bot
  exit 1
fi
```

---

## 8. Example: a long-running Node service

A minimal template for any new background service: it runs a job on a timer, exposes `/health`, and shuts down cleanly (it finishes the current job before exiting).

`my-service.mjs`:

```js
import http from 'node:http';

const PORT = Number(process.env.PORT ?? 3000);
const INTERVAL_MS = 60_000;

let shuttingDown = false;
let timer;
let currentJob = Promise.resolve();

async function doWork() {
  // your job here: fetch data, check something, send an alert...
  console.log(new Date().toISOString(), 'job ran');
}

function scheduleNext() {
  timer = setTimeout(async () => {
    currentJob = doWork().catch((err) => console.error('job failed:', err));
    await currentJob;
    if (!shuttingDown) scheduleNext();
  }, INTERVAL_MS);
}

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(shuttingDown ? 503 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: !shuttingDown, uptimeSec: Math.round(process.uptime()) }));
    return;
  }
  res.writeHead(404);
  res.end();
});

server.listen(PORT, '127.0.0.1', () => console.log(`listening on 127.0.0.1:${PORT}`));
scheduleNext();

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received, finishing current job...`);
  clearTimeout(timer);
  setTimeout(() => process.exit(1), 25_000).unref(); // hard stop if stuck
  await currentJob;
  server.close(() => process.exit(0));
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (err) => {
  console.error('unhandled rejection:', err);
  process.exit(1); // let pm2/systemd restart it
});
```

Run it:

```bash
node my-service.mjs                               # test in the foreground
curl http://127.0.0.1:3000/health                 # check health from the VPS

# with pm2
pm2 start my-service.mjs --name my-service --time
pm2 save

# or with systemd: copy the unit from 7.1 and change
#   ExecStart=/usr/bin/node /home/ubuntu/my-service/my-service.mjs
#   WorkingDirectory=/home/ubuntu/my-service
```

pm2 ecosystem file for it (`ecosystem.config.cjs`):

```js
module.exports = {
  apps: [
    {
      name: 'my-service',
      script: 'my-service.mjs',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_memory_restart: '300M',
      kill_timeout: 30_000,
      time: true,
      env: { NODE_ENV: 'production', PORT: 3000 },
    },
  ],
};
```

---

## 9. Linux basics

### Moving around and files

```bash
pwd                         # where am I
ls -la                      # list all files with details
cd ~/algo                   # go to folder   (cd .. = up, cd ~ = home, cd - = previous)
mkdir -p a/b/c              # make folders
cp file.txt backup.txt      # copy        (cp -r folder/ copy/ for folders)
mv old.txt new.txt          # move / rename
rm file.txt                 # delete file   (rm -r folder = delete folder; NO recycle bin)
cat file.txt                # print file
head -n 20 file.txt         # first 20 lines
tail -n 20 file.txt         # last 20 lines
less file.txt               # scroll a file (q to quit)
touch file.txt              # create empty file
find ~/algo -name "*.json" -not -path "*/node_modules/*"
grep -rn "ST_FACTOR" ~/algo/src   # search text in files
```

### nano editor

| Key | Action |
|---|---|
| `Ctrl+O`, `Enter` | Save |
| `Ctrl+X` | Exit |
| `Ctrl+W` | Search |
| `Ctrl+K` / `Ctrl+U` | Cut line / paste |
| `Alt+U` | Undo |

### Permissions and users

```bash
chmod 600 .env              # only the owner can read/write
chmod +x script.sh          # make executable  (then ./script.sh)
chown -R ubuntu:ubuntu ~/algo
sudo <command>              # run as admin
whoami
sudo su -                   # become root (exit to leave)
```

### System health

```bash
df -h                       # disk space
du -sh ~/algo/* | sort -h   # what uses space in a folder
free -h                     # memory
uptime                      # load average
top                         # live processes (q to quit)
htop                        # nicer top (sudo apt install -y htop)
nproc                       # CPU cores
uname -a                    # kernel info
cat /etc/os-release         # OS version
```

### Processes

```bash
ps aux | grep node          # find node processes
pgrep -fa tsx               # processes whose command contains "tsx"
kill <pid>                  # ask a process to stop (SIGTERM)
kill -9 <pid>               # force kill (last resort: the bot can't clean up)
```

### Network

```bash
curl -I https://api.india.delta.exchange      # can the VPS reach Delta?
curl ifconfig.me                              # VPS public IP (for Delta API key IP whitelist)
ping -c 4 google.com
ss -tulpn                                     # open ports and which process uses them
```

### Packages

```bash
sudo apt update             # refresh package list
sudo apt upgrade -y         # upgrade everything
sudo apt install -y <pkg>
sudo apt remove <pkg>
```

### Time

```bash
date                        # current time
timedatectl                 # timezone + NTP sync status
sudo timedatectl set-timezone Asia/Kolkata
```

### Cron (scheduled jobs)

```bash
crontab -e                  # edit your jobs
crontab -l                  # list your jobs
```

Format: `minute hour day month weekday command`

```cron
# Every day at 02:00: delete backtest CSVs older than 30 days
0 2 * * * find /home/ubuntu/algo/data -name "*.csv" -mtime +30 -delete
# Every 5 minutes: log if the bot is not online
*/5 * * * * pm2 pid supertrend-bot | grep -qv '^0$' || echo "$(date) bot down" >> /home/ubuntu/bot-down.log
```

### Firewall (ufw)

```bash
sudo ufw status
sudo ufw allow 22/tcp       # allow SSH BEFORE enabling, or SSH will be blocked
sudo ufw enable
sudo ufw deny 3000          # block a port
```

### Reboot / shutdown

```bash
sudo reboot
sudo shutdown -h now
```

---

## 10. Bot-specific commands

```bash
cd ~/algo

npm run test:connection     # read-only health check (config, API, clock, option chain, auth)
npm run backtest            # writes data/backtest-trades.csv
npm test                    # unit tests
npm run typecheck

cat data/state.json         # current bot state / open position
cp data/state.json ~/state-backup-$(date +%F).json   # back up state before risky changes

touch KILL_SWITCH           # block NEW spreads (existing ones are still managed)
rm KILL_SWITCH              # allow new spreads again

grep -E "^(MODE|DELTA_ENV|CONTRACTS)=" .env    # check paper/live, env, size without showing secrets
```

**Switching paper → live:** edit `MODE=live` in `.env`, run `npm run test:connection`, then `pm2 restart supertrend-bot`.

---

## 11. Troubleshooting

| Problem | What to run / check |
|---|---|
| `pm2 status` shows `errored` or many restarts | `pm2 logs supertrend-bot --err --lines 100 --nostream` |
| Bot not running after a reboot | `pm2 resurrect`, then `pm2 startup` + `pm2 save` |
| `deploy.sh`: "Another deploy is already running" | Wait, or check `ps aux \| grep deploy.sh`; the lock clears when the process ends |
| `deploy.sh`: ".env was missing" | `nano ~/algo/.env`, fill keys, run `bash deploy.sh` again |
| `git pull` asks for a password / fails | Section 3, "If the repo is private" |
| `git reset` / pull complains about local changes | `git status`; `git stash` or `git restore .` (never touches `.env`) |
| Delta auth errors (signature / expired) | `timedatectl` (clock sync); check the API key's IP whitelist matches `curl ifconfig.me` |
| `npm ci` fails | `node -v` (need ≥ 18; 22 recommended); `df -h` (disk full?) |
| Disk full | `du -sh ~/.pm2/logs`; `pm2 flush`; set up `pm2-logrotate` (section 3, step 10) |
| Process killed randomly | `sudo dmesg \| grep -i "killed process"` (out of memory); `free -h` |
| Two bots running | `pm2 status` **and** `systemctl status supertrend-bot`; keep only one |
