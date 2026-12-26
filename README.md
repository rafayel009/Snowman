# Snowy Day ❄️⛄

A cozy, addictive snowy-day game: collect snow from the ground, roll lumpy
snowballs, build 2-ball or 3-ball snowmen, throw snowballs at friends, and
watch the weather and the day revolve from sunrise to a starry, aurora-lit
night. Solo, private rooms with friends, or random strangers — up to 10
players share one valley.

## Tech

- **Backend:** Python + FastAPI + WebSockets (`backend/main.py`) — rooms,
  strangers matchmaking (10-player cap, overflow opens a new valley), shared
  snowball/snowman state, per-room random weather and day cycle.
- **Frontend:** HTML + Tailwind CSS (CDN) + vanilla JS canvas
  (`static/index.html`, `static/game.js`). No build step.

## Run locally

```bash
cd snowy-day-python
python3 -m venv .venv
source .venv/bin/activate        # Windows: .venv\Scripts\activate
pip install -r requirements.txt
uvicorn backend.main:app --reload --port 8000
```

Then open <http://localhost:8000> in your browser. Open it in two tabs (or
two devices on the same network, using your computer's IP) to test
multiplayer.

## How multiplayer works

- **Solo** — just you and the snow.
- **Create a room** — you get a 4-character code; friends use
  **Join with code** to enter the same valley.
- **Play with strangers** — one click, no code. You are matched into a
  public valley with up to **10 players**; when a valley is full, the next
  players automatically land in a fresh valley. Strangers valleys are
  completely separate from coded rooms and cannot be entered with a code.

Everyone in a room/valley shares the same snowballs, snowmen, weather and
sky. Before entering multiplayer you pick your name, character, hat and
scarf/coat colours.

## Deploying (important)

This game has a **Python backend**, so it needs a host that runs Python:

- ✅ **Render**, **Railway**, **Fly.io**, or any **VPS** — start command:
  `uvicorn backend.main:app --host 0.0.0.0 --port $PORT`
- ❌ **Netlify / Vercel static hosting will NOT run the backend** — they only
  serve static files, so multiplayer (rooms/strangers) would not work there.
  At most they could host a solo-only copy of the frontend.

Example (Render): create a Web Service from this folder, build command
`pip install -r requirements.txt`, start command as above.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8000` (via uvicorn flag) | Port to listen on |
| `BOT_LOBBY_CODE` | *(set in code)* | Private testing bot-lobby room code |
| `LEADERBOARD_PATH` | `leaderboard.json` | Where today's leaderboard is stored |

## Controls

- **Cursor / touch** moves your character and aims. Drag on the ground snow
  to roll and grow a snowball (it leaves a trench); drag the sky to pan.
- **Cursor stack / throw:** you can walk while holding a ball. Raising
  the cursor raises your hand (capped a little above your head).
  **Click and hold** and the black dotted throw line appears — aim and
  release to throw; there is no line before you click, and you plant
  your feet while aiming. **Near a snowman/base ball, just click it to
  stack** — no button needed; your hand stretches up to the snowman's
  top so the next ball can be placed. Releasing low beside yourself
  drops the ball. Walking is slower and eased, ball in hand or not.
- **Throw / Stack** mode buttons + the big action button still work as a
  backup; **Drop** and **Pick up** buttons too. Keyboard: `A`/`D` or
  `←`/`→` walk (also while carrying a ball), `W`/`S` or `↑`/`↓`
  raise/lower
  your hand while carrying (same height caps as the cursor, up to the
  snowman's top when stacking), `Space` action, `T` throw mode,
  `B` stack mode, `X` drop. Moving the pointer hands control back to
  the cursor; keys are ignored while typing in chat/name fields.
- Brush snow off snowmen with your cursor before the load breaks them!
- **Phones:** gameplay is landscape-only — portrait phones show a
  friendly rotate-your-phone prompt. Tap **⛶ Fullscreen** (home screen
  or HUD) for fullscreen landscape where the browser supports it. In
  landscape the buttons sit on **both sides** for your thumbs (left:
  Throw/Stack mode; right: action / pick up / drop), the centre stays
  clear for touch controls, and the view zooms out slightly on narrow
  screens.
- **Performance:** the game auto-tunes quality to your device — if
  frames run long it lowers the pixel-ratio cap and particle counts,
  and restores them when there is headroom. Scenery (mountains, forest,
  cabin, pines, balls) is pre-rendered to sprites, and multiplayer sync
  is throttled/batched.

## Features

- **Decorate snowmen** (🎩): change hat (top hat / earmuffs / Santa /
  beanie / crown / none), scarf colour, eyes (coal / star / button /
  sleepy) and nose (carrot / pinecone / stick / berry) on the snowman
  nearest you. **📸 Photo** downloads a PNG of the scene.
- **Mini-games** (🎮): **target throw** (60 seconds, rings worth
  10/20/30), **snowman race** (first to finish a 3-ball snowman; bots
  race too in the bot lobby), and **team snow fight** (red vs blue —
  hit the other team to score; teams auto-assigned in multiplayer).
- **Chat + emoji** (💬): multiplayer chat (rate- and length-limited)
  with speech bubbles, plus quick-emoji buttons.
- **Leaderboard + daily challenge** (🏆): today's top scores and a
  rotating daily challenge with a 🏅 badge. Stored in a small JSON file
  (`leaderboard.json`, path overridable with `LEADERBOARD_PATH`); on
  read-only hosts it simply lives in memory.
- **New areas:** a slippery **frozen lake** (right — you and loose
  balls slide), a **snowy hill** (left — balls roll downhill), and an
  **igloo** building spot (middle — carry 12 snowballs there and click
  the spot, or use the igloo button in the decorate panel).
- **Pet** (🐧/🦊): a penguin or fox follows you and occasionally
  fetches a loose snowball.
- **Sound:** 🎵 cozy synth winter music toggle, snow-crunch footsteps
  and rolling sounds. 🔊 mutes everything.

All of it is built to stay smooth: decorations/areas/pet are a handful
of cheap canvas shapes, terrain is a precomputed lookup, chat and
leaderboard traffic is throttled, and the adaptive-quality system
still steps resolution/particles down on weak devices.

## Project layout

```
snowy-day-python/
├── backend/
│   └── main.py        # FastAPI app: static hosting + WebSocket multiplayer
├── static/
│   ├── index.html     # Tailwind UI shell (menus, HUD, buttons)
│   ├── game.js        # Canvas game engine
│   └── favicon.svg    # Snowman site icon (browser tab)
├── requirements.txt
└── README.md
```

## Scaling / smoothness under rush

- Server coalesces all player/entity updates into one snapshot per room
  at 12 Hz (latest state wins) instead of broadcasting every message to
  every player, so traffic stays flat as rooms fill up.
- Sends are non-blocking with backpressure: a slow client skips stale
  snapshots instead of stalling the room.
- Strangers valleys hold max 10 players (overflow opens a new valley);
  private rooms cap at 20. Entities cap at 400 per room.
- Client culls off-screen players/snowmen/piles and trims snow
  particles automatically when many players are present, on top of the
  adaptive quality system.
- Load-tested with 64 simultaneous WebSocket clients (50 strangers +
  14 in one room) at 10 Hz movement/entity updates: 0 errors,
  ~11 messages/sec received per client.
