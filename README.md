# Pulse — a lightweight Zoom-style messenger

A self-contained Flask + Socket.IO messaging app with direct messages, group
chats, channels, threaded replies, file sharing, recorded audio/video
messages, WebRTC voice & video calls, and meeting scheduling. Single SQLite
database, no external services required — runs on your laptop or any small
web host.

## What's inside

- **Direct messages & group chats** — persistent, real-time via Socket.IO
- **Channels** — public (browsable/joinable) or private, like Slack channels
- **Threaded conversations** — reply to any message in a side thread panel
- **File sharing** — drag in any file, shown as an inline attachment card
- **Audio/video messages** — record straight from the browser mic/camera
- **Voice & video calls** — WebRTC peer-to-peer, works for 1:1 and small groups
- **Meeting scheduling** — schedule a meeting, invite people, join with one click
- **Cross-device** — it's a responsive web app: works in any modern browser on
  Windows, macOS, Linux, or mobile, with no separate "Windows build" needed

## How it's built (and why it's lightweight)

- **Backend:** Flask, Flask-SocketIO (threading mode — no eventlet/gevent
  compile step, so it installs cleanly on Windows), Flask-Login, SQLAlchemy
  with SQLite (a single `messenger.db` file, zero setup).
- **Frontend:** plain HTML/CSS/JS (no build step, no npm, no bundler) using
  the native `MediaRecorder` and `RTCPeerConnection` browser APIs. Socket.IO's
  client is loaded from a CDN.
- **Calls:** signaling (who's calling whom, SDP offers/answers, ICE
  candidates) travels over the same Socket.IO connection as chat. Audio/video
  itself flows directly between browsers (peer-to-peer), so the server stays
  light even during calls.

Total footprint is a handful of Python/HTML/JS files and one SQLite file —
no Docker, no Redis, no message queue needed for personal or small-team use.

---

## Part 1 — Install and run on Windows

### 1. Install Python
Download Python 3.11+ from https://www.python.org/downloads/ and during
installation **check "Add python.exe to PATH"**.

### 2. Unzip the project
Unzip `pulse-messenger.zip` anywhere, e.g. `C:\Users\<you>\pulse-messenger`.

### 3. Open a terminal in that folder
In File Explorer, open the folder, then type `cmd` in the address bar and
press Enter (or right-click → "Open in Terminal").

### 4. Create a virtual environment and install dependencies
```bat
python -m venv venv
venv\Scripts\activate
pip install -r requirements.txt
```

### 5. Run the app
```bat
python app.py
```
You should see:
```
Zoom-style Messenger running -> http://localhost:5000
```

### 6. Open it
Go to **http://localhost:5000** in Chrome, Edge, or Firefox. Click
**Create one** to register your first account. Open the same URL in another
browser (or an incognito window) to register a second account and try
messaging/calling between them.

> Voice/video calls and audio/video message recording need camera/microphone
> permission — your browser will prompt for it the first time.

### Running it every day
Once installed, you only need steps 4 (`venv\Scripts\activate`) and 5
(`python app.py`) to start it again — no need to reinstall anything.

### Letting other devices on your network connect
`app.py` already binds to `0.0.0.0`, so anyone on the same Wi-Fi/LAN can open
`http://<your-computer's-IP>:5000` (find your IP with `ipconfig`). Great for
testing on a phone or another PC in the same room.

---

## Part 2 — Publish it on the web

The app is a normal Flask + Socket.IO service, so it runs on any host that
supports long-lived WebSocket connections. Three good lightweight options:

### Option A — Quick public link with ngrok (fastest, good for demos)
1. Install ngrok: https://ngrok.com/download
2. Run your app locally (`python app.py`)
3. In another terminal: `ngrok http 5000`
4. Share the `https://xxxx.ngrok-free.app` URL it prints — that's a real,
   public, HTTPS link to your local server (needed for camera/mic access,
   since browsers require HTTPS for those on non-localhost origins).

### Option B — Other small cloud hosts (Railway, Fly.io, PythonAnywhere, etc.)
For Render specifically, see the detailed walkthrough further down (Option
D) — it covers the free-vs-paid plan tradeoff and persistent storage, which
matters for this app. For other platforms, the general shape is the same:
1. Push this project to a GitHub repository.
2. Create a new "Web Service" on your platform of choice and point it at the
   repo.
3. Set the **build command** to `pip install -r requirements-render.txt`
   (this adds `gunicorn` + `eventlet` on top of the base requirements).
4. Set the **start command** to:
   ```
   gunicorn --worker-class eventlet -w 1 app:app --bind 0.0.0.0:$PORT
   ```
5. Set an environment variable `SECRET_KEY` to a long random string.
6. Deploy. Your platform will give you a public `https://...` URL.

> Note: SQLite works fine for small teams, but most of these platforms
> reset the filesystem on redeploy unless you attach a persistent disk (see
> Option D) or point `DATA_DIR` at one. For serious long-term use, pointing
> `SQLALCHEMY_DATABASE_URI` in `app.py` at a managed Postgres database
> instead (most platforms offer one with a single click, plus
> `psycopg2-binary` in requirements) is more robust than SQLite-on-a-disk.

### Option C — Your own VPS (DigitalOcean, Linode, a home server, etc.)
```bash
git clone <your-repo>
cd pulse-messenger
python3 -m venv venv
source venv/bin/activate
pip install -r requirements.txt gunicorn eventlet
export SECRET_KEY="a-long-random-string"
gunicorn --worker-class eventlet -w 1 app:app --bind 0.0.0.0:8000
```
Put Nginx or Caddy in front of it for HTTPS (Caddy gets you a free
Let's Encrypt certificate automatically) and proxy `/socket.io/` through as
well as normal HTTP traffic — both Nginx and Caddy support WebSocket
proxying with standard config.

---

### Option D — GitHub + Render (recommended if you don't already have hosting)

Unlike shared/Passenger hosting, Render runs your app as a single normal
process, so real-time delivery (Socket.IO) works properly out of the box —
the database-polling fallback described later in this README still runs
underneath as a safety net, but you should see instant message delivery and
much snappier call setup here than on cPanel.

**1. Push this project to GitHub** (a public or private repo both work).

**2. Important plan choice first — read this before deploying:**
Render's *Hobby* plan is the free **workspace** plan, but the web service
*instance* underneath it is a separate choice:
- The **Free instance type** has no persistent disk and spins down after 15
  minutes of inactivity — fine for trying the app out, but every restart
  wipes all accounts, messages, and uploaded files (SQLite and the
  `uploads/` folder live on that ephemeral disk).
- A small **paid instance** (e.g. "Starter", a few dollars/month) stays
  running and supports adding a **persistent disk** (~$0.25/GB/month) so
  your data actually survives restarts and redeploys.

If you want this to behave like a real, persistent messenger for you and
your contacts, budget for a paid instance + a small persistent disk. If
you're just kicking the tyres, the free instance is fine — just know a
restart means starting over.

**3. Deploy — two ways:**

*Easiest: Blueprint.* This repo includes a `render.yaml`. In the Render
dashboard, choose **New → Blueprint**, point it at your GitHub repo, and
Render reads `render.yaml` to set everything up (build command, start
command, a 1GB persistent disk mounted at `/var/data`, and a random
`SECRET_KEY`) automatically. Double-check the `plan:` value in that file
against Render's current instance names/pricing before confirming.

*Manual setup instead:* Choose **New → Web Service**, connect your repo,
and set:
| Field | Value |
|---|---|
| Build Command | `pip install -r requirements-render.txt` |
| Start Command | `gunicorn --worker-class eventlet -w 1 app:app` |
| Environment variable `SECRET_KEY` | any long random string |

If you add a persistent disk (Render's Disks tab, e.g. mounted at
`/var/data`), also set the environment variable `DATA_DIR=/var/data` so the
database and uploads are actually written there instead of the ephemeral
local disk.

**4. Push notifications:** run `python3 generate_vapid_keys.py` once
(locally, or via Render's shell) and add the two printed values as
`VAPID_PRIVATE_KEY` / `VAPID_PUBLIC_KEY` environment variables in the
Render dashboard, same as the cPanel instructions below.

**5. Visit the `.onrender.com` URL Render gives you** (or attach a custom
domain in the dashboard) and register your first account.

> Note: `passenger_wsgi.py` and `requirements.txt` in this repo are for the
> cPanel deployment path below — Render ignores them and uses
> `requirements-render.txt` / the Procfile instead.

### Option E — cPanel shared hosting ("Setup Python App" / Passenger)
The project ships with a `passenger_wsgi.py` file specifically for this. In
cPanel, open **Setup Python App → Create Application** and fill in:

| Field | Value |
|---|---|
| Python version | The **highest available** (3.9+). Don't use the old 3.6.x default — this app needs Python 3.9 or newer. |
| Application root | A new folder name, e.g. `bwsmessenger` (cPanel creates it under your home directory — **not** inside `public_html`) |
| Application URL | Your subdomain, e.g. `bwsmessenger.yourdomain.com`, path left blank |
| Application startup file | `passenger_wsgi.py` |
| Application Entry point | `application` |

Click **Create**. Then:
1. Upload every file from this project (`app.py`, `models.py`, `passenger_wsgi.py`,
   `requirements.txt`, `templates/`, `static/`, `uploads/`) into the
   **Application root** folder via File Manager or SFTP.
2. On the app's page, copy the "Enter to the virtual environment" command
   cPanel shows you, run it in **Tools → Terminal** (or SSH), then run:
   ```
   pip install -r requirements.txt
   ```
3. Back on the Setup Python App page, add an environment variable
   `SECRET_KEY` with a long random value (under **Environment variables**).
4. Click **Restart** on the app.
5. Visit your subdomain and register your first account.

**Important caveat for this hosting type:** cPanel's Python App runs through
Apache + Passenger, which is a standard request/response WSGI host — it does
not guarantee WebSocket support. Socket.IO automatically falls back to HTTP
long-polling in that case, so chat, threads, and typing indicators keep
working, just with a small delay per update instead of instant push, and
video/voice calls still connect fine since the actual audio/video streams
peer-to-peer once signaling completes. If your host does proxy WebSockets
you'll get instant delivery automatically — no config changes needed either
way.

---

## Push notifications (optional but recommended)

Pulse can send background notifications for new messages (including voice
and video messages) and incoming calls, even when nobody has the tab open.
This needs a one-time setup:

1. In cPanel Terminal, activate your app's virtualenv and run:
   ```
   python3 generate_vapid_keys.py
   ```
2. It prints two values, `VAPID_PRIVATE_KEY` and `VAPID_PUBLIC_KEY`. Add both
   as **Environment variables** on the Setup Python App page (same place you
   added `SECRET_KEY`).
3. Click **Restart** on the app.
4. In the app itself, click your avatar → **🔔 Enable push notifications**
   (each person does this once per browser/device they want notified on).

Without this setup, everything else in the app works exactly the same —
notifications just won't fire until the keys are added.

## Calls on shared hosting

Voice/video calls use a database-backed signaling relay instead of raw
Socket.IO, specifically because shared hosts often split a single app across
several independent server processes with no shared memory between them —
which breaks plain Socket.IO call signaling silently. The tradeoff is that
connecting a call takes a second or two longer (the two sides find each
other via a database poll rather than an instant push), but it works
reliably regardless of how many processes the host spins up. Once connected,
audio/video itself flows directly between the two browsers as normal WebRTC.

## Notes & known limits

- Group video calls use a peer-to-peer mesh (every participant connects
  directly to every other participant), which works well up to roughly 4-6
  people. For larger meetings you'd want a media server (e.g. LiveKit,
  Jitsi's backend, or mediasoup) instead of pure mesh WebRTC.
- Uploaded files are stored in the `uploads/` folder next to `app.py`. Back
  that folder up along with `messenger.db` if you care about your data.
- The default `SECRET_KEY` in `app.py` is fine for local use only — always
  set a real `SECRET_KEY` environment variable before publishing on the web.
- This is a from-scratch project inspired by the *idea* of Zoom's chat +
  meetings experience — it isn't affiliated with or built from Zoom's actual
  code or design assets.
