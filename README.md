# UNO

Real-time multiplayer UNO with private rooms, quick match, reconnection, and a leaderboard.

Live multiplayer needs a Node.js host (GitHub Pages is static-only and cannot run Socket.IO).

## Features

- Create / join rooms by code
- Quick match queue
- Full UNO rules (skip, reverse, +2, wild, +4, UNO call + catch)
- 7-card starting hands
- Reconnect with the same player ID
- Persistent SQLite leaderboard (wins / win rate)
- Mobile-friendly UI

## Run locally

```bash
npm install
npm start
```

Open http://localhost:3000

## Deploy (recommended: Render free tier)

1. Go to [https://render.com](https://render.com) → **New** → **Web Service**.
2. Connect this repository (`aross197/UNO`).
3. Settings:
   - **Runtime**: Node
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
   - **Instance type**: Free
4. Click **Create Web Service**.

Render will give you a public URL like `https://uno-xxxx.onrender.com`.

> Free instances spin down after inactivity. First load after idle can take ~30–50 seconds.

### Optional: persistent disk (keeps leaderboard across restarts)

On Render, add a **Disk** mounted at `/data` and set environment variable:

```
DB_PATH=/data/uno-arena.sqlite
```

## Other hosts

Works on Railway, Fly.io, Glitch, or any Node host that supports native modules (`better-sqlite3`).

## How to play

1. Enter a name → **Create Room** or **Quick Match**.
2. Share the room code with friends.
3. Host presses **Start** when 2–4 players are ready (each player gets **7 cards**).
4. Match colors / numbers, call UNO, catch others who forget.

Have fun.
