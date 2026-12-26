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

## Controls

- **Cursor / touch** moves your character and aims. Drag on the ground snow
  to roll and grow a snowball (it leaves a trench); drag the sky to pan.
- **Cursor stack / throw:** while holding a ball, raising the cursor
  raises your hand (capped a little above your head). Move the ball over
  a snowman and release to stack it — near a snowman your hand stretches
  up to its top so the next ball can be placed. Hold, aim at a target,
  and release to throw. Releasing low beside yourself drops the ball.
- **Throw / Stack** mode buttons + the big action button still work as a
  backup; **Drop** and **Pick up** buttons too. Keyboard: `Space`
  action, `T` throw mode, `B` stack mode, `X` drop.
- Brush snow off snowmen with your cursor before the load breaks them!
- **Phones:** gameplay is landscape-only — portrait phones show a
  friendly rotate-your-phone prompt. In landscape the view zooms out
  slightly on narrow screens and the HUD/buttons compact automatically
  so the ground stays clear.

## Project layout

```
snowy-day-python/
├── backend/
│   └── main.py        # FastAPI app: static hosting + WebSocket multiplayer
├── static/
│   ├── index.html     # Tailwind UI shell (menus, HUD, buttons)
│   └── game.js        # Canvas game engine
├── requirements.txt
└── README.md
```
