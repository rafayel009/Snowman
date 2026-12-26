'use strict';
/* Snowy Day — canvas game engine (solo + multiplayer via WebSocket) */
const canvas = document.getElementById('game');
let ctx = canvas.getContext('2d');   // swapped briefly when pre-rendering sprites
const mainCtx = ctx;
let W = 0, H = 0, DPR = 1, VIEW = 1, PORTRAIT = false, SHORT = false;
/* Adaptive quality: level 0 = full, 1 = balanced, 2 = light. FPS is
   measured in the main loop; if frames run long we step down (lower DPR
   cap, fewer flakes/sparkles), and step back up when there is headroom. */
const QUALITY = { level: 0, dprCap: 1.75, flakeScale: 1, sparkles: 90,
                  auroraBands: 3, chunkCap: 160, ema: 16, coolT: 0, goodT: 0 };
const QUALITY_LEVELS = [
  { dprCap: 1.75, flakeScale: 1,    sparkles: 90, auroraBands: 3, chunkCap: 160 },
  { dprCap: 1.5,  flakeScale: 0.65, sparkles: 45, auroraBands: 2, chunkCap: 120 },
  { dprCap: 1.25, flakeScale: 0.4,  sparkles: 0,  auroraBands: 1, chunkCap: 80 },
];
let sceneryDirty = true;   // pre-rendered layers/sprites need a rebuild
function applyQuality(level) {
  level = Math.max(0, Math.min(2, level));
  if (level === QUALITY.level && QUALITY.applied) return;
  QUALITY.level = level; QUALITY.applied = true;
  Object.assign(QUALITY, QUALITY_LEVELS[level]);
  resize();
}
function resize() {
  const iw = window.innerWidth, ih = window.innerHeight;
  PORTRAIT = ih > iw;
  SHORT = ih < 520;                    // landscape phone: short screen
  // Cap pixel ratio: full device DPR (often 3 on phones) is the single
  // biggest fill-rate cost. Phones get a lower cap than desktop.
  const cap = (iw <= 900 || SHORT) ? Math.min(QUALITY.dprCap, 1.5) : QUALITY.dprCap;
  DPR = Math.min(window.devicePixelRatio || 1, cap);
  // Zoom out on narrow screens so ~700 world px stay visible: character,
  // snowman and aim target remain reachable. Desktop/large: VIEW = 1.
  // (Portrait phones get a rotate prompt overlay instead of gameplay.)
  VIEW = Math.max(0.52, Math.min(1, iw / 700));
  W = iw / VIEW; H = ih / VIEW;
  canvas.width = Math.round(iw * DPR); canvas.height = Math.round(ih * DPR);
  ctx = mainCtx;
  ctx.setTransform(DPR * VIEW, 0, 0, DPR * VIEW, 0, 0);
  sceneryDirty = true;
}
const toLogicalX = cx => cx / VIEW;
const toLogicalY = cy => cy / VIEW;
window.addEventListener('resize', resize);
window.addEventListener('orientationchange', resize);
// Phones / low-core devices start one step lighter; adaptive quality
// can still step back up if frames are fast.
if (window.innerWidth <= 900 ||
    (typeof navigator !== 'undefined' && (navigator.hardwareConcurrency || 8) <= 4)) {
  QUALITY.level = 1; Object.assign(QUALITY, QUALITY_LEVELS[1]);
}
QUALITY.applied = true;
resize();

const WORLD_W = 2600;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;
const rand = (a, b) => a + Math.random() * (b - a);
const TAU = Math.PI * 2;
function mulberry(seed) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6D2B79F5) >>> 0; let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
let uidC = 1;
const uid = () => 'e' + (uidC++) + Math.random().toString(36).slice(2, 7);

/* ---------- ground snow depth (depletable, trench-forming) ---------- */
const COLS = 260, COL_W = WORLD_W / COLS;
let snowDepth = new Float32Array(COLS).fill(26);
const snowGainFactor = new Float32Array(COLS);
for (let i = 0; i < COLS; i++) snowGainFactor[i] = 0.7 + 0.3 * Math.sin(i * 1.7);
const colAt = x => clamp(Math.floor(x / COL_W), 0, COLS - 1);
function groundBaseY() { return H * (SHORT ? 0.70 : 0.78); }
function groundY(x) {
  const hill = Math.sin(x * 0.0016) * 14 + Math.sin(x * 0.004 + 2) * 6;
  return groundBaseY() + hill - snowDepth[colAt(x)] * 0.55;
}
function groundSlope(x) { return (groundY(x + 14) - groundY(x - 14)) / 28; }

/* ---------- weather + day cycle ---------- */
const WEATHER = {
  clear:    { label: 'Clear & bright',  snow: 0.15, wind: 0.15, fog: 0.05, cloud: 0.1,  direct: 1.0 },
  calm:     { label: 'Calm & crisp',    snow: 0.35, wind: 0.1,  fog: 0.08, cloud: 0.25, direct: 0.85 },
  flurries: { label: 'Light flurries',  snow: 0.55, wind: 0.35, fog: 0.15, cloud: 0.5,  direct: 0.6 },
  steady:   { label: 'Steady snow',     snow: 0.85, wind: 0.4,  fog: 0.3,  cloud: 0.8,  direct: 0.35 },
  overcast: { label: 'Grey overcast',   snow: 0.4,  wind: 0.25, fog: 0.45, cloud: 1.0,  direct: 0.12 },
  blizzard: { label: 'Blizzard!',       snow: 1.6,  wind: 1.0,  fog: 0.65, cloud: 1.0,  direct: 0.05 },
};
const DAY_LEN = 240; // seconds per full day
const state = {
  mode: 'menu',           // menu | solo | multi
  weather: 'steady', weatherFrom: 'steady', weatherT: 1,
  weatherTimer: rand(45, 80),
  dayT: 0.32,             // 0..1 (0.25 sunrise, 0.5 noon, 0.75 dusk, 0/1 midnight)
  windGust: 0, score: 0, combo: 0, comboT: 0, time: 0,
  camX: 700, sound: true, botLobby: false,
};
function computeWeatherMix() {
  const a = WEATHER[state.weatherFrom], b = WEATHER[state.weather], t = state.weatherT;
  return { snow: lerp(a.snow, b.snow, t), wind: lerp(a.wind, b.wind, t),
           fog: lerp(a.fog, b.fog, t), cloud: lerp(a.cloud, b.cloud, t),
           direct: lerp(a.direct, b.direct, t) };
}
/* Per-frame caches: weather mix / sun / phase were recomputed (and
   allocated) dozens of times per frame by every draw helper. */
let frameCount = 0, cacheFrame = -1, cWM = null, cSun = null, cPhase = 'day';
function refreshCaches() {
  cWM = computeWeatherMix();
  const ang = (state.dayT - 0.25) * TAU;
  const elev = Math.sin(ang);
  cSun = { elev, azim: Math.cos(ang), isDay: elev > -0.08 };
  const t = state.dayT;
  cPhase = (t > 0.2 && t < 0.32) ? 'sunrise'
         : (t >= 0.32 && t < 0.68) ? 'day'
         : (t >= 0.68 && t < 0.8) ? 'dusk' : 'night';
  cacheFrame = frameCount;
}
function weatherMix() { if (cacheFrame !== frameCount) refreshCaches(); return cWM; }
function setWeather(w, announce = true) {
  if (!WEATHER[w] || w === state.weather) return;
  state.weatherFrom = state.weather; state.weather = w; state.weatherT = 0;
  if (announce) toast('🌦️ ' + WEATHER[w].label);
}
/* sun elevation -1..1 and light direction (cached per frame) */
function sunInfo() { if (cacheFrame !== frameCount) refreshCaches(); return cSun; }
function phaseName() { if (cacheFrame !== frameCount) refreshCaches(); return cPhase; }

/* ---------- audio (soft synth) ---------- */
let AC = null;
function beep(freq, dur = 0.12, type = 'sine', vol = 0.12, slide = 0) {
  if (!state.sound) return;
  try {
    AC = AC || new (window.AudioContext || window.webkitAudioContext)();
    const o = AC.createOscillator(), g = AC.createGain();
    o.type = type; o.frequency.value = freq;
    if (slide) o.frequency.exponentialRampToValueAtTime(Math.max(40, freq + slide), AC.currentTime + dur);
    g.gain.setValueAtTime(vol, AC.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, AC.currentTime + dur);
    o.connect(g).connect(AC.destination); o.start(); o.stop(AC.currentTime + dur);
  } catch (e) { /* no audio */ }
}
const sfx = {
  roll: () => beep(rand(180, 240), 0.08, 'triangle', 0.04),
  pickup: () => beep(520, 0.1, 'sine', 0.1, 200),
  throwIt: () => beep(700, 0.18, 'sine', 0.09, -420),
  splat: () => beep(160, 0.16, 'triangle', 0.16, -80),
  stack: () => { beep(440, 0.12, 'sine', 0.12); setTimeout(() => beep(660, 0.14, 'sine', 0.12), 90); },
  breakIt: () => beep(220, 0.35, 'triangle', 0.16, -150),
  pop: () => beep(900, 0.07, 'square', 0.05, -500),
};

/* ---------- avatars ---------- */
const CHARACTERS = [
  { id: 'kid',   emoji: '🧒', skin: '#ffd9b3', hair: '#5b3a1e' },
  { id: 'girl',  emoji: '👧', skin: '#ffe0c2', hair: '#2e1a0e' },
  { id: 'fox',   emoji: '🦊', skin: '#f59e4c', hair: '#c2410c', ears: 'fox' },
  { id: 'bear',  emoji: '🐻', skin: '#b07a45', hair: '#7c4a21', ears: 'round' },
  { id: 'bunny', emoji: '🐰', skin: '#f3f4f6', hair: '#d1d5db', ears: 'long' },
  { id: 'cat',   emoji: '🐱', skin: '#fbbf24', hair: '#d97706', ears: 'cat' },
];
const HATS = [
  { id: 'none', emoji: '🚫' }, { id: 'beanie', emoji: '🧶' },
  { id: 'tophat', emoji: '🎩' }, { id: 'earmuff', emoji: '🎧' },
  { id: 'santa', emoji: '🎅' },
];
const COLOURS = ['#e63b2e', '#1d8fe0', '#22a94b', '#f59e0b', '#a855f7', '#ec4899', '#14b8a6', '#f8fafc'];
const myAvatar = { character: 'kid', hat: 'beanie', scarf: COLOURS[0], coat: COLOURS[1] };
const charOf = a => CHARACTERS.find(c => c.id === (a && a.character)) || CHARACTERS[0];

/* ---------- entities ---------- */
let balls = [];      // {id,x,y,vx,vy,r,seed,state,owner,spin,squash}
let snowmen = [];    // {id,x,layers:[{r,seed,off}],snowLoad,seed,blink,wave}
let piles = [];      // {id,x,w,h,seed,age,accessory}
let chunks = [];     // flying snow chunks
let flakes = [];
let sparkles = [];
let remotePlayers = {};  // id -> {id,name,avatar,x,pose,facing,carryR,react,bubble,tx}
let remoteArr = [], remoteDirty = true;
function getRemote() {
  if (remoteDirty) { remoteArr = Object.values(remotePlayers); remoteDirty = false; }
  return remoteArr;
}
let bots = [];
const HIT_LINES = ['Aree!', 'Thanda! 🥶', 'Nice shot!', 'Amar pala!', 'Ouch!', 'Hehe!', 'Brr!', 'Wait wait!'];
const REACTS = ['jump', 'shake', 'duck', 'wave', 'spin'];

const player = {
  x: 1300, facing: 1, pose: 'idle', walkPhase: 0, speed: 0, velX: 0,
  carry: null,            // ball being held
  rolling: null,          // ball being rolled on ground
  action: null,           // {kind:'pickup', ball} walk-to-pickup (empty hands only)
  throwAnim: 0, react: null, reactT: 0, bubble: '', bubbleT: 0,
  handLift: 96,           // how high the held ball is (px above ground)
  aiming: false,          // press-holding with a ball: cursor stack/throw
  name: 'Snowy', avatar: myAvatar, hitCooldown: 0,
};
const pointer = { x: W / 2, y: H / 2, down: false, downX: 0, downY: 0, downT: 0,
                  worldX: 1300, panning: false, lastX: 0, moved: 0 };
let actionMode = 'throw'; // throw | stack

function newBall(x, y, r) {
  return { id: uid(), x, y, vx: 0, vy: 0, r, seed: (Math.random() * 1e9) | 0,
           state: 'loose', owner: 'me', spin: 0, squash: 0, restT: 0 };
}
function addScore(n) {
  state.combo++; state.comboT = 4;
  state.score += n * Math.min(state.combo, 5);
  document.getElementById('scoreChip').textContent =
    '⭐ ' + state.score + (state.combo > 1 ? '  🔥x' + Math.min(state.combo, 5) : '');
}
let toastTimer = null;
function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg; el.style.opacity = 1;
  el.style.transform = 'translate(-50%,0)';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.style.opacity = 0; }, 2600);
}

/* ---------- networking ---------- */
let ws = null, myId = 'me', roomKind = null;
function wsUrl() {
  return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws';
}
function netSend(obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }
function syncEntity(e, kind) {
  if (state.mode !== 'multi') return;
  netSend({ type: 'entity', entity: { ...e, kind } });
}
function syncDelete(id) {
  if (state.mode !== 'multi') return;
  netSend({ type: 'entity_del', id });
}
function connectMulti(joinMsg) {
  return new Promise((resolve, reject) => {
    ws = new WebSocket(wsUrl());
    let settled = false;
    ws.onopen = () => ws.send(JSON.stringify({ type: 'join', ...joinMsg,
      name: player.name, avatar: player.avatar, x: player.x }));
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data);
      if (m.type === 'joined') {
        myId = m.playerId; roomKind = m.roomKind;
        state.botLobby = !!m.botLobby;
        state.dayT = ((m.dayElapsed / DAY_LEN) + 0.32) % 1;
        setWeather(m.weather, false);
        remotePlayers = {}; remoteDirty = true;
        for (const p of m.players) if (p.id !== myId)
          remotePlayers[p.id] = { ...p, tx: p.x };
        balls = []; snowmen = []; piles = [];
        for (const e of m.entities) applyRemoteEntity(e);
        updateRoomChip(m.roomCode);
        settled = true; resolve(m);
      } else if (m.type === 'error') {
        if (!settled) { settled = true; reject(new Error(m.message)); }
        else toast('⚠️ ' + m.message);
      } else if (m.type === 'player_joined') {
        remotePlayers[m.player.id] = { ...m.player, tx: m.player.x }; remoteDirty = true;
        toast('👋 ' + m.player.name + ' joined'); updatePlayersChip();
      } else if (m.type === 'player_left') {
        const p = remotePlayers[m.playerId];
        if (p) toast('👋 ' + p.name + ' left');
        delete remotePlayers[m.playerId]; remoteDirty = true; updatePlayersChip();
      } else if (m.type === 'player') {
        const p = remotePlayers[m.player.id] ||
          (remoteDirty = true, remotePlayers[m.player.id] = { ...m.player });
        Object.assign(p, m.player); p.tx = m.player.x;
      } else if (m.type === 'entity') {
        applyRemoteEntity(m.entity);
      } else if (m.type === 'entities') {
        for (const e of m.entities) applyRemoteEntity(e);
      } else if (m.type === 'entity_del') {
        balls = balls.filter(b => b.id !== m.id);
        snowmen = snowmen.filter(s => s.id !== m.id);
        piles = piles.filter(p => p.id !== m.id);
      } else if (m.type === 'weather') {
        setWeather(m.weather);
      } else if (m.type === 'hit') {
        if (m.targetId === myId) reactPlayer();
      }
    };
    ws.onerror = () => { if (!settled) { settled = true; reject(new Error('Connection failed')); } };
    ws.onclose = () => { if (state.mode === 'multi') toast('🔌 Disconnected'); };
  });
}
function applyRemoteEntity(e) {
  if (e.kind === 'ball') {
    const b = balls.find(x => x.id === e.id);
    if (b) Object.assign(b, e); else balls.push({ squash: 0, restT: 0, ...e });
  } else if (e.kind === 'snowman') {
    const s = snowmen.find(x => x.id === e.id);
    if (s) Object.assign(s, e); else snowmen.push({ blink: rand(1, 4), wave: 0, ...e });
  } else if (e.kind === 'pile') {
    const p = piles.find(x => x.id === e.id);
    if (p) Object.assign(p, e); else piles.push({ age: 0, ...e });
  }
}
function updateRoomChip(code) {
  const chip = document.getElementById('roomChip');
  if (roomKind === 'room' && code) { chip.textContent = '🏠 Room code: ' + code; chip.classList.remove('hidden'); }
  else if (roomKind === 'strangers') { chip.textContent = '🌍 Strangers valley'; chip.classList.remove('hidden'); }
  else chip.classList.add('hidden');
  updatePlayersChip();
}
function updatePlayersChip() {
  const chip = document.getElementById('playersChip');
  if (state.mode !== 'multi') { chip.classList.add('hidden'); return; }
  const names = [player.name + ' (you)', ...getRemote().map(p => p.name)];
  chip.textContent = '👥 ' + names.join(', ');
  chip.classList.remove('hidden');
}
let netPlayerT = 0, lastPlayerMsg = '';
function netTick(dt) {
  if (state.mode !== 'multi') return;
  netPlayerT -= dt;
  if (netPlayerT > 0) return;
  netPlayerT = 0.1;                    // 10 Hz is plenty with interpolation
  const st = {
    x: Math.round(player.x), pose: player.pose, facing: player.facing,
    carryR: player.carry ? Math.round(player.carry.r) : 0,
    handLift: Math.round(player.handLift / 4) * 4,
    react: player.reactT > 0 ? player.react : null,
    bubble: player.bubbleT > 0 ? player.bubble : '',
  };
  const key = st.x + '|' + st.pose + '|' + st.facing + '|' + st.carryR + '|' +
              st.handLift + '|' + st.react + '|' + st.bubble;
  if (key !== lastPlayerMsg) {         // only send when something changed
    lastPlayerMsg = key;
    netSend({ type: 'player', state: st });
  }
  // flying/rolling balls: one batched message instead of one per ball
  let batch = null;
  for (const b of balls) {
    if (b.owner === 'me' && (b.state === 'flying' || b.state === 'rolling')) {
      (batch || (batch = [])).push({ ...ballState(b), kind: 'ball' });
    }
  }
  if (batch) netSend({ type: 'entities', entities: batch });
}
const ballState = b => ({ id: b.id, x: Math.round(b.x), y: Math.round(b.y),
  vx: Math.round(b.vx), vy: Math.round(b.vy), r: Math.round(b.r),
  seed: b.seed, state: b.state, spin: b.spin });
const snowmanState = s => ({ id: s.id, x: Math.round(s.x), layers: s.layers,
  snowLoad: Math.round(s.snowLoad * 100) / 100, seed: s.seed });
const pileState = p => ({ id: p.id, x: Math.round(p.x), w: Math.round(p.w),
  h: Math.round(p.h), seed: p.seed, accessory: p.accessory });

/* ---------- reactions / speech ---------- */
function reactPlayer() {
  if (player.hitCooldown > 0) return;
  player.hitCooldown = 1.2;
  player.react = REACTS[(Math.random() * REACTS.length) | 0];
  player.reactT = 0.9;
  player.bubble = HIT_LINES[(Math.random() * HIT_LINES.length) | 0];
  player.bubbleT = 1.8;
  sfx.splat();
}
function reactBot(bot) {
  if (bot.hitCooldown > 0) return;
  bot.hitCooldown = 1.2;
  bot.react = REACTS[(Math.random() * REACTS.length) | 0];
  bot.reactT = 0.9;
  bot.bubble = HIT_LINES[(Math.random() * HIT_LINES.length) | 0];
  bot.bubbleT = 1.8;
}

/* ---------- snowman logic ---------- */
function snowmanHeight(s) { return s.layers.reduce((a, l) => a + l.r * 1.55, 0); }
function breakSnowman(s, cause) {
  snowmen = snowmen.filter(x => x.id !== s.id);
  syncDelete(s.id);
  const gy = groundY(s.x);
  let y = gy;
  for (const layer of s.layers) {
    y -= layer.r * 1.55;
    for (let i = 0; i < 16; i++) {
      chunks.push({ x: s.x + rand(-layer.r, layer.r), y: y + rand(-8, 8),
        vx: rand(-160, 160), vy: rand(-260, -40), r: rand(3, 9),
        seed: (Math.random() * 1e9) | 0, life: rand(0.7, 1.4) });
    }
  }
  const totalR = s.layers.reduce((a, l) => a + l.r, 0);
  const pile = { id: uid(), x: s.x, w: totalR * 2.6, h: totalR * 0.85,
                 seed: s.seed, age: 0,
                 accessory: s.layers.length >= 3 ? 'tophat' : 'earmuff' };
  piles.push(pile); syncEntity(pileState(pile), 'pile');
  sfx.breakIt();
  toast(cause === 'snow' ? '⛄💥 Too much snow — it collapsed!'
        : cause === 'heavy' ? '⛄💥 Too heavy — it collapsed!'
        : '⛄💥 It collapsed into a snow pile!');
}
function stackTarget() {
  // nearest snowman or loose base ball near cursor, else ground spot
  let best = null, bestD = 260;
  for (const s of snowmen) {
    const d = Math.abs(s.x - pointer.worldX);
    if (d < bestD) { bestD = d; best = { kind: 'snowman', s, x: s.x }; }
  }
  for (const b of balls) {
    if (b.state !== 'loose' || b.r < 20) continue;
    const d = Math.abs(b.x - pointer.worldX);
    if (d < bestD) { bestD = d; best = { kind: 'base', b, x: b.x }; }
  }
  if (best) return best;
  return { kind: 'ground', x: clamp(pointer.worldX, 80, WORLD_W - 80) };
}
/* ---------- cursor hand-height controls ----------
   Raising the cursor raises the held ball, capped at a realistic reach
   (a little above the head). Near a snowman in stack position the hand
   rises further, up to the snowman's top, so the next ball can be placed. */
const HAND_LOW = 76;                       // waist/chest height
const handMaxLift = ball =>                // normal carry cap, heavy = lower
  138 - clamp(((ball ? ball.r : 30) - 34) * 0.45, 0, 16);
function cursorStackCandidate() {
  // nearest snowman / loose base ball near the cursor (forgiving radius)
  let best = null, bestD = 175;
  for (const sm of snowmen) {
    const d = Math.abs(sm.x - pointer.worldX);
    if (d < bestD) { bestD = d; best = { kind: 'snowman', s: sm, x: sm.x }; }
  }
  for (const b of balls) {
    if (b.state !== 'loose' || b.r < 20 || b === player.carry) continue;
    const d = Math.abs(b.x - pointer.worldX);
    if (d < bestD) { bestD = d; best = { kind: 'base', b, x: b.x }; }
  }
  return best;
}
function stackTopY(t) {
  return groundY(t.x) - (t.kind === 'snowman' ? snowmanHeight(t.s) : t.b.r * 1.55);
}
const STACK_REACH = 155;   // player must be this close to stack by click
function inStackPosition() {
  // Click-to-stack: carrying a ball, standing near a snowman/base ball,
  // and clicking on/near it stacks — no button needed. If the player is
  // far from the snowman/base, this is null and the click throws instead.
  if (!player.carry) return null;
  const t = cursorStackCandidate();
  if (!t) return null;
  return Math.abs(player.x - t.x) <= STACK_REACH ? t : null;
}
function releaseCursorAction() {
  const b = player.carry; if (!b) return;
  const t = inStackPosition();
  if (t) {                    // near the snowman/base + click/release: stack
    placeStackedBall(b, t);   // never walk while carrying a ball
    updateActionBar();
    return;
  }
  // released low, right next to yourself: gentle drop
  if (Math.abs(pointer.worldX - player.x) < 64 &&
      pointer.y > groundY(player.x) - 92) { doDrop(); return; }
  doThrow();                                 // otherwise: throw at the target
}
function placeStackedBall(ball, target) {
  if (target.kind === 'snowman') {
    const s = target.s;
    if (s.layers.length >= 3) { breakSnowman(s, 'fourth'); dropBall(ball, true); return; }
    const topR = s.layers[s.layers.length - 1].r;
    if (ball.r > topR * 1.25 && s.layers.length >= 2) {
      breakSnowman(s, 'heavy'); dropBall(ball, true); return;
    }
    s.layers.push({ r: ball.r, seed: ball.seed, off: rand(-5, 5) });
    s.snowLoad = Math.max(0, s.snowLoad - 0.15);
    removeBall(ball);
    syncEntity(snowmanState(s), 'snowman');
    sfx.stack(); addScore(s.layers.length >= 3 ? 30 : 20);
    toast(s.layers.length >= 3 ? '🎩 Classic 3-ball snowman!' : '🎧 Chubby earmuff snowman!');
  } else if (target.kind === 'base') {
    const base = target.b;
    const s = { id: uid(), x: base.x, seed: base.seed, snowLoad: 0, blink: rand(1, 4), wave: 0,
      layers: [{ r: base.r, seed: base.seed, off: 0 },
               { r: ball.r, seed: ball.seed, off: rand(-5, 5) }] };
    removeBall(base); removeBall(ball);
    snowmen.push(s); syncEntity(snowmanState(s), 'snowman');
    sfx.stack(); addScore(20); toast('🎧 Chubby earmuff snowman!');
  } else {
    ball.state = 'loose'; ball.x = target.x;
    ball.y = groundY(target.x) - ball.r * 0.82; ball.vx = ball.vy = 0;
    ball.owner = 'me';
    syncEntity(ballState(ball), 'ball');
    sfx.stack(); addScore(5); toast('❄️ Base ready — stack another ball on it!');
  }
  player.carry = null;
}
function removeBall(b) {
  balls = balls.filter(x => x.id !== b.id);
  syncDelete(b.id);
  if (player.carry === b) player.carry = null;
}
function dropBall(ball, crumble = false) {
  if (!ball) return;
  ball.state = 'loose';
  ball.x = player.x + player.facing * (ball.r + 14);
  ball.y = groundY(ball.x) - ball.r * 0.82;
  ball.vx = ball.vy = 0; ball.owner = 'me';
  if (player.carry === ball) player.carry = null;
  syncEntity(ballState(ball), 'ball');
}

/* ---------- input ---------- */
function screenToWorld(sx) { return sx + state.camX; }
canvas.addEventListener('pointerdown', e => {
  canvas.setPointerCapture(e.pointerId);
  const lx = toLogicalX(e.clientX), ly = toLogicalY(e.clientY);
  pointer.down = true; pointer.x = lx; pointer.y = ly;
  pointer.downX = lx; pointer.downY = ly;
  pointer.downT = performance.now(); pointer.moved = 0; pointer.lastX = lx;
  pointer.worldX = screenToWorld(lx);
  if (state.mode === 'menu') return;
  if (player.carry) {          // hold + aim with cursor; release stacks or throws
    player.aiming = true; player.action = null;
    return;
  }
  const gy = groundY(pointer.worldX);
  if (ly < gy - 90) {
    pointer.panning = true;           // sky drag = camera pan, never a ball
    return;
  }
  // tap a loose ball to kick / pick it
  const tapped = balls.find(b => b.state === 'loose' &&
    Math.hypot(b.x - pointer.worldX, b.y - ly) < b.r + 16);
  if (tapped && !player.carry) {
    if (Math.abs(tapped.x - player.x) < 190) { pickUpBall(tapped); return; }
    tapped.vx = (tapped.x < pointer.worldX ? -1 : 1) * rand(120, 220);
    tapped.vy = -rand(180, 300); tapped.state = 'flying'; tapped.owner = 'me';
    tapped.spin = rand(-6, 6); sfx.pop();
    syncEntity(ballState(tapped), 'ball');
    return;
  }
  // press into ground snow and roll to collect
  if (!player.carry && !player.rolling) {
    const depth = snowDepth[colAt(pointer.worldX)];
    const r = clamp(12 + depth * 0.3, 13, 20);
    const b = newBall(pointer.worldX, groundY(pointer.worldX) - r * 0.82, r);
    b.state = 'rolling';
    balls.push(b); player.rolling = b;
    player.x = clamp(pointer.worldX - player.facing * (r + 26), 60, WORLD_W - 60);
    sfx.roll();
  }
});
canvas.addEventListener('pointermove', e => {
  const lx = toLogicalX(e.clientX), ly = toLogicalY(e.clientY);
  pointer.x = lx; pointer.y = ly;
  pointer.worldX = screenToWorld(lx);
  if (!pointer.down) return;
  pointer.moved += Math.abs(lx - pointer.lastX);
  if (pointer.panning) {
    state.camX = clamp(state.camX - (lx - pointer.lastX), 0, Math.max(0, WORLD_W - W));
  } else if (player.rolling) {
    rollBallTo(player.rolling, pointer.worldX);
  }
  pointer.lastX = lx;
});
function endPointer(e) {
  if (!pointer.down) return;
  pointer.down = false; pointer.panning = false;
  if (e && e.clientX !== undefined) {   // aim at where it was actually released
    pointer.x = toLogicalX(e.clientX); pointer.y = toLogicalY(e.clientY);
    pointer.worldX = screenToWorld(pointer.x);
  }
  if (player.aiming) {
    player.aiming = false;
    if (player.carry) {
      const heldMs = performance.now() - pointer.downT;
      // quick click near a snowman/base stacks straight away (no button);
      // a quick tap anywhere else just keeps the ball in hand
      if (heldMs < 170 && pointer.moved < 14 && !inStackPosition()) return;
      releaseCursorAction(); return;
    }
  }
  if (player.rolling) {
    const b = player.rolling; player.rolling = null;
    if (b.r < 11) {           // too small: crumbles back into the snow
      for (let i = 0; i < 8; i++) chunks.push({ x: b.x, y: b.y, vx: rand(-70, 70),
        vy: rand(-140, -30), r: rand(2, 5), seed: (Math.random() * 1e9) | 0, life: 0.7 });
      removeBall(b); toast('❄️ Too small — roll it bigger!');
    } else {
      pickUpBall(b);          // release = ball stays in hands
    }
  }
}
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);

function rollBallTo(b, targetX) {
  const dx = targetX - b.x;
  const step = clamp(dx, -42, 42);
  const from = b.x;
  b.x = clamp(b.x + step, 50, WORLD_W - 50);
  // collect snow along the path, leaving a trench
  const dist = Math.abs(b.x - from);
  if (dist > 0.5) {
    const c = colAt(b.x);
    const take = Math.min(snowDepth[c] - 4, dist * 0.22);  // ball forms faster
    if (take > 0) {
      snowDepth[c] -= take;
      const area = Math.PI * b.r * b.r + take * b.r * 2.8;
      b.r = Math.min(64, Math.sqrt(area / Math.PI));
    }
    if (Math.random() < 0.3) sfx.roll();
  }
  b.y = groundY(b.x) - b.r * 0.82;
  player.facing = step >= 0 ? 1 : -1;
  const rollX = clamp(b.x - player.facing * (b.r + 30), 60, WORLD_W - 60);
  player.x = lerp(player.x, rollX, 0.45);   // smooth follow while rolling
  // (ball sync is batched in netTick — not on every pointermove)
}
function pickUpBall(b) {
  b.state = 'held'; b.vx = b.vy = 0; b.owner = 'me';
  player.carry = b; player.action = null;
  player.velX = 0; player.speed = 0;   // ball in hand = character stops
  sfx.pickup(); syncEntity(ballState(b), 'ball');
  updateActionBar();
}

/* ---------- actions (buttons) ---------- */
function throwVelocity() {
  const handX = player.x + player.facing * 20;
  const handY = groundY(player.x) - (player.handLift || 110)
              - (player.carry ? player.carry.r * 0.25 : 0);
  const heavy = player.carry ? clamp(38 / player.carry.r, 0.45, 1.15) : 1;
  // ballistic solution: the ball flies along the dotted arc and lands at
  // the cursor target (heavy balls fall a bit short). This guarantees a
  // real throw with proper velocity instead of a drop at the feet.
  let tx = pointer.worldX;
  let ty = Math.min(pointer.y, groundY(tx) - 6);
  tx = handX + (tx - handX) * clamp(heavy, 0.55, 1);
  const dx = tx - handX, dy = ty - handY;
  const flight = clamp(Math.abs(dx) / 640, 0.5, 1.2);
  let vx = dx / flight;
  let vy = (dy - 0.5 * 1500 * flight * flight) / flight;
  // never a feeble lob when aiming away from yourself
  if (Math.abs(pointer.worldX - player.x) > 90 && Math.abs(vx) < 260)
    vx = Math.sign(pointer.worldX - player.x) * 260;
  vy = clamp(vy, -1020, 260);
  // aim assist toward nearest opponent/bot in throw mode
  let best = null, bestD = 420;
  const targets = [...getRemote(), ...bots];
  for (const t of targets) {
    const d = Math.abs(t.x - pointer.worldX);
    if (d < bestD) { bestD = d; best = t; }
  }
  if (best) {
    const bx = best.x, by = groundY(best.x) - 80;
    const bf = clamp(Math.abs(bx - handX) / 620, 0.45, 1.25);
    vx = lerp(vx, (bx - handX) / bf, 0.55);
    vy = lerp(vy, (by - handY) / bf - 0.5 * 1500 * bf, 0.55);
  }
  return { vx, vy, handX, handY };
}
function doThrow() {
  const b = player.carry; if (!b) return;
  const { vx, vy, handX, handY } = throwVelocity();
  b.x = handX; b.y = handY; b.vx = vx; b.vy = vy;
  b.state = 'flying'; b.owner = 'me'; b.spin = clamp(vx * 0.012, -9, 9);
  player.carry = null; player.throwAnim = 0.45;
  player.facing = vx >= 0 ? 1 : -1;
  sfx.throwIt(); syncEntity(ballState(b), 'ball');
  updateActionBar();
}
function doStack() {
  const b = player.carry; if (!b) return;
  const target = stackTarget();
  if (Math.abs(player.x - target.x) > STACK_REACH) {
    toast('⛄ Come near the snowman/ball to stack — you stop while holding a ball');
    return;
  }
  placeStackedBall(b, target);
  updateActionBar();
}
function doAction() {
  if (!player.carry) return;
  if (actionMode === 'throw') doThrow(); else doStack();
}
function doDrop() { if (player.carry) { dropBall(player.carry); updateActionBar(); } }
function doPick() {
  if (player.carry) return;
  let best = null, bestD = 320;
  for (const b of balls) {
    if (b.state !== 'loose') continue;
    const d = Math.abs(b.x - player.x);
    if (d < bestD) { bestD = d; best = b; }
  }
  if (best) {
    player.action = { kind: 'pickup', ball: best };
    toast('🚶 Walking to the ball…');
  } else toast('❄️ No loose ball nearby — roll one from the snow!');
}
function setMode(m) {
  actionMode = m;
  document.getElementById('modeThrow').classList.toggle('selected', m === 'throw');
  document.getElementById('modeStack').classList.toggle('selected', m === 'stack');
  updateActionBar();
}
function updateActionBar() {
  const btn = document.getElementById('btnAction');
  const hint = document.getElementById('hint');
  btn.textContent = actionMode === 'throw' ? '🎯 Throw!' : '⛄ Stack it!';
  btn.disabled = !player.carry;
  document.getElementById('btnDrop').disabled = !player.carry;
  document.getElementById('btnPick').disabled = !!player.carry;
  hint.textContent = player.carry
    ? 'You stop while holding a ball 🖐️ · near a snowman/ball, click it = stack ⛄ · far: hold, aim (black dotted line), release = throw 🎯'
    : 'Drag on the ground snow to roll a ball ❄️';
}
window.addEventListener('keydown', e => {
  if (state.mode === 'menu') return;
  if (e.code === 'Space') { e.preventDefault(); doAction(); }
  else if (e.key === 't' || e.key === 'T') setMode('throw');
  else if (e.key === 'b' || e.key === 'B') setMode('stack');
  else if (e.key === 'x' || e.key === 'X') doDrop();
});

/* ---------- bots (secret bot lobby, simulated locally) ---------- */
function spawnBots() {
  const defs = [
    { name: 'Mira', avatar: { character: 'girl', hat: 'earmuff', scarf: '#ec4899', coat: '#a855f7' } },
    { name: 'Rafi', avatar: { character: 'fox', hat: 'beanie', scarf: '#22a94b', coat: '#e63b2e' } },
    { name: 'Tuku', avatar: { character: 'bunny', hat: 'santa', scarf: '#f59e0b', coat: '#14b8a6' } },
  ];
  bots = defs.map((d, i) => ({ id: 'bot' + i, name: d.name, avatar: d.avatar,
    x: 800 + i * 520, facing: 1, pose: 'idle', walkPhase: rand(0, 6),
    carry: null, rolling: null, think: rand(0.5, 2), targetX: 800 + i * 520,
    react: null, reactT: 0, bubble: '', bubbleT: 0, hitCooldown: 0, throwAnim: 0 }));
}
function updateBot(bot, dt) {
  bot.think -= dt;
  const gy = groundY(bot.x);
  if (bot.rolling) {
    const b = bot.rolling;
    const dir = bot.facing;
    b.x += dir * 130 * dt;
    const c = colAt(b.x);
    const take = Math.min(snowDepth[c] - 4, 130 * dt * 0.32);
    if (take > 0) { snowDepth[c] -= take;
      b.r = Math.min(52, Math.sqrt(b.r * b.r + take * b.r * 1.5)); }
    b.y = groundY(b.x) - b.r * 0.82;
    bot.x = b.x - dir * (b.r + 30);
    bot.pose = 'crouch';
    if (b.r >= bot.wantR || b.x < 140 || b.x > WORLD_W - 140) {
      bot.rolling = null; b.state = 'held'; bot.carry = b; bot.think = rand(0.4, 1.2);
    }
    return;
  }
  if (bot.carry) {
    const b = bot.carry;
    bot.handLift = 118;
    b.x = bot.x + bot.facing * 16; b.y = gy - 118 - b.r * 0.4;
    bot.pose = 'carry';
    if (bot.think <= 0) {
      const roll = Math.random();
      if (roll < 0.45) {           // throw at player or another bot
        const targets = [{ x: player.x }, ...bots.filter(x => x !== bot)];
        const t = targets[(Math.random() * targets.length) | 0];
        const flight = clamp(Math.abs(t.x - b.x) / 600, 0.45, 1.2);
        b.vx = (t.x - b.x) / flight + rand(-40, 40);
        b.vy = ((groundY(t.x) - 80) - b.y) / flight - 0.5 * 1500 * flight;
        b.state = 'flying'; b.owner = bot.id; b.spin = rand(-7, 7);
        bot.facing = b.vx >= 0 ? 1 : -1; bot.throwAnim = 0.45;
        bot.carry = null; bot.think = rand(0.8, 2);
      } else if (roll < 0.8) {     // stack
        let best = null, bestD = 700;
        for (const s of snowmen) { const d = Math.abs(s.x - bot.x);
          if (d < bestD) { bestD = d; best = { kind: 'snowman', s, x: s.x }; } }
        for (const ob of balls) { if (ob.state === 'loose' && ob.r >= 20) {
          const d = Math.abs(ob.x - bot.x);
          if (d < bestD) { bestD = d; best = { kind: 'base', b: ob, x: ob.x }; } } }
        if (best && Math.abs(best.x - bot.x) > 90) {
          bot.targetX = best.x; bot.pendingStack = best;
        } else {
          const savedX = player.x, savedCarry = player.carry;
          // reuse placement logic with bot as actor via temporary swap
          botPlace(bot, best || { kind: 'ground', x: bot.x + bot.facing * 90 });
          player.x = savedX; player.carry = savedCarry;
        }
        bot.think = rand(0.8, 2);
      } else {                     // drop
        b.state = 'loose'; b.x = bot.x + bot.facing * (b.r + 14);
        b.y = groundY(b.x) - b.r * 0.82; b.vx = b.vy = 0;
        bot.carry = null; bot.think = rand(0.5, 1.5);
      }
    }
  }
  // walking toward target
  const dx = bot.targetX - bot.x;
  if (Math.abs(dx) > 8) {
    const heavy = bot.carry ? clamp(40 / bot.carry.r, 0.45, 1) : 1;
    const sp = 175 * heavy;
    bot.x += clamp(dx, -sp * dt, sp * dt);
    bot.facing = dx >= 0 ? 1 : -1;
    bot.walkPhase += dt * 9;
    if (!bot.carry) bot.pose = 'walk';
    if (bot.pendingStack && Math.abs(bot.pendingStack.x - bot.x) <= 90 && bot.carry) {
      botPlace(bot, bot.pendingStack); bot.pendingStack = null;
    }
  } else if (!bot.carry) bot.pose = 'idle';
  if (bot.think <= 0 && !bot.carry && !bot.rolling) {
    if (Math.random() < 0.75) {    // start rolling a new ball
      bot.facing = Math.random() < 0.5 ? -1 : 1;
      const b = newBall(bot.x + bot.facing * 60, 0, 13);
      b.y = groundY(b.x) - b.r * 0.82; b.state = 'rolling'; b.owner = bot.id;
      balls.push(b); bot.rolling = b; bot.wantR = rand(24, 46);
    } else {
      bot.targetX = clamp(bot.x + rand(-600, 600), 140, WORLD_W - 140);
      bot.think = rand(1, 2.5);
    }
  }
}
function botPlace(bot, target) {
  const ball = bot.carry; if (!ball) return;
  bot.carry = null;
  if (target.kind === 'snowman') {
    const s = target.s;
    if (s.layers.length >= 3) { breakSnowman(s, 'fourth'); }
    else if (ball.r > s.layers[s.layers.length - 1].r * 1.25 && s.layers.length >= 2) {
      breakSnowman(s, 'heavy');
    } else {
      s.layers.push({ r: ball.r, seed: ball.seed, off: rand(-5, 5) });
      balls = balls.filter(x => x.id !== ball.id);
      sfx.stack(); return;
    }
    ball.state = 'loose'; ball.x = bot.x + bot.facing * 70;
    ball.y = groundY(ball.x) - ball.r * 0.82; ball.vx = ball.vy = 0;
  } else if (target.kind === 'base') {
    const s = { id: uid(), x: target.b.x, seed: target.b.seed, snowLoad: 0,
      blink: rand(1, 4), wave: 0,
      layers: [{ r: target.b.r, seed: target.b.seed, off: 0 },
               { r: ball.r, seed: ball.seed, off: rand(-5, 5) }] };
    balls = balls.filter(x => x.id !== target.b.id && x.id !== ball.id);
    snowmen.push(s); sfx.stack();
  } else {
    ball.state = 'loose'; ball.x = target.x;
    ball.y = groundY(target.x) - ball.r * 0.82; ball.vx = ball.vy = 0;
  }
}

/* ---------- physics + world update ---------- */
function update(dt) {
  frameCount++; state.time += dt;
  const wm = weatherMix();
  state.weatherT = Math.min(1, state.weatherT + dt / 9);
  state.dayT = (state.dayT + dt / DAY_LEN) % 1;
  state.windGust = Math.sin(state.time * 0.35) * wm.wind
                 + Math.sin(state.time * 1.3) * wm.wind * 0.5;
  if (state.mode === 'solo') {
    state.weatherTimer -= dt;
    if (state.weatherTimer <= 0) {
      state.weatherTimer = rand(45, 80);
      const choices = Object.keys(WEATHER).filter(w => w !== state.weather);
      setWeather(choices[(Math.random() * choices.length) | 0]);
    }
  }
  if (state.comboT > 0) { state.comboT -= dt; if (state.comboT <= 0) state.combo = 0; }

  // snow accumulates on the ground
  const gain = wm.snow * dt * 0.85;   // ground refills a bit faster too
  for (let i = 0; i < COLS; i++) {
    const d = snowDepth[i] + gain * snowGainFactor[i];
    snowDepth[i] = d > 46 ? 46 : d;
  }

  updatePlayer(dt);
  for (const bot of bots) updateBot(bot, dt);
  for (const p of getRemote()) {
    p.x = lerp(p.x, p.tx ?? p.x, Math.min(1, dt * 10));
    if (p.reactT > 0) p.reactT -= dt;
  }
  updateBalls(dt, wm);
  updateSnowmen(dt, wm);
  // piles merge into ground; roll-through handled in rollBallTo via depth
  for (const p of piles) {
    p.age += dt;
    if (p.age > 55) { p.h -= dt * 1.6; p.w -= dt * 2.2; }
    const c = colAt(p.x);
    snowDepth[c] = Math.min(48, snowDepth[c] + dt * 0.25);
  }
  piles = piles.filter(p => p.h > 3);
  // chunks: in-place compaction (no per-frame array allocation), capped
  if (chunks.length > QUALITY.chunkCap)
    chunks.splice(0, chunks.length - QUALITY.chunkCap);
  let cw = 0;
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    c.life -= dt; c.vy += 1300 * dt; c.x += c.vx * dt; c.y += c.vy * dt;
    const gy = groundY(c.x);
    if (c.y > gy) { c.y = gy; c.vy *= -0.25; c.vx *= 0.6; }
    if (c.life > 0) chunks[cw++] = c;
  }
  chunks.length = cw;
  updateFlakes(dt, wm);
  netTick(dt);
}

function updatePlayer(dt) {
  player.hitCooldown = Math.max(0, player.hitCooldown - dt);
  player.reactT = Math.max(0, player.reactT - dt);
  player.bubbleT = Math.max(0, player.bubbleT - dt);
  player.throwAnim = Math.max(0, player.throwAnim - dt);

  let targetX = null;
  if (player.carry) {
    // Ball in hand = character stops. No walking while carrying, ever:
    // stack by clicking near the snowman/base, or throw from where you stand.
    player.action = null;
    player.velX = 0; player.speed = 0;
    if (pointer.worldX !== player.x)
      player.facing = pointer.worldX >= player.x ? 1 : -1;
  } else if (player.action) {
    const a = player.action;
    targetX = a.ball.x;                       // walk to pick up (empty hands)
    if (Math.abs(targetX - player.x) <= 60) {
      if (a.ball.state === 'loose') pickUpBall(a.ball);
      player.action = null; updateActionBar();
      targetX = null;
    }
  } else if (!player.rolling && state.mode !== 'menu') {
    targetX = clamp(pointer.worldX, 60, WORLD_W - 60);
  }
  if (targetX !== null) {
    // slower, smoother walking: ease in/out, speed scales with distance
    const dx = targetX - player.x;
    const MAX_WALK = 165;                     // was 245 — calmer pace
    const desired = Math.abs(dx) <= 8 ? 0 : clamp(dx * 2.1, -MAX_WALK, MAX_WALK);
    player.velX = lerp(player.velX || 0, desired, 1 - Math.exp(-dt * 5.5));
    if (Math.abs(desired) < 1 && Math.abs(player.velX) < 4) player.velX = 0;
    player.x = clamp(player.x + player.velX * dt, 60, WORLD_W - 60);
    player.speed = Math.abs(player.velX);
    if (player.speed > 10) {
      player.facing = player.velX >= 0 ? 1 : -1;
      player.walkPhase += dt * (3.5 + player.speed * 0.038);
    }
  } else if (!player.carry) {
    player.velX = lerp(player.velX || 0, 0, 1 - Math.exp(-dt * 8));
    if (Math.abs(player.velX) < 4) player.velX = 0;
    player.speed = Math.abs(player.velX);
  }

  if (player.rolling) player.pose = 'crouch';
  else if (player.throwAnim > 0) player.pose = 'throw';
  else if (player.carry) player.pose = 'carry';   // stands still holding ball
  else if (player.speed > 0) player.pose = 'walk';
  else player.pose = 'idle';

  if (player.carry) {
    const b = player.carry;
    const gy = groundY(player.x);
    // cursor height -> hand height, capped a little above the head
    let targetLift = clamp(gy - pointer.y, HAND_LOW, handMaxLift(b));
    // stacking: near a snowman/base with cursor raised, reach its top
    const cand = cursorStackCandidate();
    if (cand && Math.abs(player.x - cand.x) <= STACK_REACH) {
      const topLift = gy - stackTopY(cand) + b.r * 0.55;
      targetLift = clamp(Math.max(targetLift, topLift), HAND_LOW, 198);
    }
    player.handLift = lerp(player.handLift || 96, targetLift, Math.min(1, dt * 7));
    const reach = clamp((player.handLift - 90) / 60, 0, 1);
    b.x = player.x + player.facing * (17 + reach * 7);
    b.y = gy - player.handLift - b.r * 0.25
        + Math.sin(player.walkPhase * 2) * (player.speed > 0 ? 2.5 : 0.8);
  } else {
    player.handLift = lerp(player.handLift || 96, 96, Math.min(1, dt * 5));
  }
  // brush snow off snowmen with cursor
  if (state.mode !== 'menu') {
    for (const s of snowmen) {
      const topY = groundY(s.x) - snowmanHeight(s);
      if (Math.abs(pointer.worldX - s.x) < s.layers[0].r + 26 &&
          pointer.y > topY - 30 && pointer.y < groundY(s.x)) {
        if (s.snowLoad > 0.02) {
          s.snowLoad = Math.max(0, s.snowLoad - dt * 0.55);
          if (Math.random() < 0.4) chunks.push({ x: s.x + rand(-24, 24),
            y: topY + rand(0, 30), vx: rand(-60, 60), vy: rand(-30, 40),
            r: rand(2, 5), seed: (Math.random() * 1e9) | 0, life: 0.8 });
          player.pose = 'brush';
          if (Math.random() < dt * 2) syncEntity(snowmanState(s), 'snowman');
        }
      }
    }
  }
  // camera follows player softly, edge-push pans
  if (!pointer.panning && state.mode !== 'menu') {
    const viewCx = state.camX + W / 2;
    const want = clamp(player.x - W / 2, 0, Math.max(0, WORLD_W - W));
    if (Math.abs(player.x - viewCx) > W * 0.32)
      state.camX = lerp(state.camX, want, Math.min(1, dt * 2.2));
  }
}

function updateBalls(dt, wm) {
  const G = 1500;
  for (const b of [...balls]) {
    b.squash = Math.max(0, b.squash - dt * 6);
    if (b.state === 'flying') {
      const drag = clamp(0.32 / (b.r * 0.06), 0.06, 0.5);  // small balls drag more
      b.vx -= b.vx * drag * dt;
      b.vy -= b.vy * drag * 0.6 * dt;
      b.vy += G * dt;
      b.vx += state.windGust * 130 * dt * clamp(26 / b.r, 0.3, 1.6);
      b.vx += -b.spin * 14 * dt;                              // Magnus curve
      b.x += b.vx * dt; b.y += b.vy * dt;
      if (Math.hypot(b.vx, b.vy) > 520 && Math.random() < 0.6)
        chunks.push({ x: b.x, y: b.y, vx: -b.vx * 0.12, vy: rand(-30, 30),
          r: rand(1.5, 3.5), seed: (Math.random() * 1e9) | 0, life: 0.5 });
      const gy = groundY(b.x) - b.r * 0.82;
      if (b.y >= gy) {
        b.y = gy;
        const impact = Math.abs(b.vy);
        if (impact > 780 || (impact > 560 && b.r < 20)) { crumbleBall(b); continue; }
        b.squash = clamp(impact / 900, 0.15, 0.55);
        snowDepth[colAt(b.x)] = Math.max(5, snowDepth[colAt(b.x)] - impact * 0.004);
        if (impact > 240) {
          b.vy = -b.vy * clamp(0.42 - b.r * 0.004, 0.12, 0.4);
          b.vx *= 0.72; sfx.splat();
        } else {
          b.state = 'loose'; b.vy = 0;
          syncEntity(ballState(b), 'ball');
        }
      }
      if (b.x < 30 || b.x > WORLD_W - 30) { b.vx *= -0.5; b.x = clamp(b.x, 30, WORLD_W - 30); }
      checkBallHits(b);
    } else if (b.state === 'loose') {
      const gy = groundY(b.x) - b.r * 0.82;
      if (Math.abs(b.vx) > 6) {
        b.vx += -groundSlope(b.x) * 620 * dt;                 // downhill roll
        b.vx -= b.vx * 1.6 * dt;                              // rolling friction
        b.x += b.vx * dt;
        const c = colAt(b.x);                                  // scoop as it rolls
        const take = Math.min(snowDepth[c] - 5, Math.abs(b.vx) * dt * 0.1);
        if (take > 0 && b.r < 60) { snowDepth[c] -= take; b.r += take * 0.12; }
      } else b.vx = 0;
      b.y = lerp(b.y, gy, Math.min(1, dt * 14));
    }
  }
}
function crumbleBall(b) {
  for (let i = 0; i < 14; i++) chunks.push({ x: b.x, y: b.y,
    vx: b.vx * 0.3 + rand(-150, 150), vy: rand(-300, -40), r: rand(2.5, 7),
    seed: (Math.random() * 1e9) | 0, life: rand(0.6, 1.2) });
  const pile = { id: uid(), x: b.x, w: b.r * 2.4, h: b.r * 0.7,
                 seed: b.seed, age: 40, accessory: null };
  piles.push(pile); syncEntity(pileState(pile), 'pile');
  removeBall(b); sfx.splat();
}
function checkBallHits(b) {
  if (Math.hypot(b.vx, b.vy) < 190) return;
  const targets = [];
  if (b.owner !== 'me') targets.push({ who: 'me', x: player.x, react: reactPlayer });
  for (const bot of bots)
    if (b.owner !== bot.id) targets.push({ who: bot.id, x: bot.x, react: () => reactBot(bot) });
  for (const p of getRemote())
    if (b.owner !== p.id) targets.push({ who: p.id, x: p.x, react: () => {
      if (b.owner === 'me') { netSend({ type: 'hit', targetId: p.id }); addScore(15); }
    }});
  for (const t of targets) {
    const ty = groundY(t.x) - 82;
    if (Math.hypot(b.x - t.x, b.y - ty) < b.r + 30) {
      t.react();
      if (b.owner === 'me' && t.who !== 'me') addScore(15);
      for (let i = 0; i < 12; i++) chunks.push({ x: b.x, y: b.y,
        vx: rand(-170, 170), vy: rand(-240, 20), r: rand(2, 6),
        seed: (Math.random() * 1e9) | 0, life: 0.8 });
      crumbleBall(b);
      return;
    }
  }
  // hit a resting ball: knock it rolling or break it
  for (const ob of balls) {
    if (ob === b || ob.state !== 'loose') continue;
    if (Math.hypot(b.x - ob.x, b.y - ob.y) < b.r + ob.r * 0.85) {
      ob.vx = b.vx * 0.55; ob.owner = b.owner;
      if (Math.abs(b.vx) > 640 && ob.r < 24) crumbleBall(ob);
      crumbleBall(b);
      return;
    }
  }
}
function updateSnowmen(dt, wm) {
  for (const s of [...snowmen]) {
    s.blink -= dt; if (s.blink < -0.14) s.blink = rand(1.6, 4.5);
    s.wave = Math.max(0, (s.wave || 0) - dt);
    if (Math.random() < dt * 0.05) s.wave = 1.6;
    s.snowLoad += wm.snow * dt * 0.016;
    if (s.snowLoad > 1) breakSnowman(s, 'snow');
  }
}
function updateFlakes(dt, wm) {
  const target = Math.floor((40 + wm.snow * 340) * QUALITY.flakeScale);
  while (flakes.length < target)
    flakes.push({ x: state.camX + rand(-80, W + 80), y: rand(-40, -5),
      r: rand(1, 3.4), ph: rand(0, TAU), fall: rand(0.7, 1.3) });
  if (flakes.length > target) flakes.length = target;
  const t = state.time, windX = state.windGust * 190;
  const fallScale = dt * (0.7 + wm.snow * 0.55);
  for (const f of flakes) {
    const terminal = 46 + f.r * 26;                 // fluttering terminal velocity
    f.y += terminal * f.fall * fallScale;
    f.x += (Math.sin(t + f.ph) * 26 + windX) * dt;
    if (f.y > H + 6 || f.x < state.camX - 120 || f.x > state.camX + W + 120) {
      f.x = state.camX + rand(-80, W + 80); f.y = rand(-40, -5);
    }
  }
}

/* ---------- rendering helpers ---------- */
/* Pre-rendered sprites + scenery layers: static art (pines, cabin body,
   mountains, forest) is drawn once to offscreen canvases and blitted,
   instead of hundreds of path fills every frame. */
function makeSprite(w, h, scale, draw) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * scale));
  c.height = Math.max(1, Math.round(h * scale));
  const g = c.getContext('2d');
  g.setTransform(scale, 0, 0, scale, 0, 0);
  const saved = ctx; ctx = g;
  try { draw(g); } finally { ctx = saved; }
  return c;
}
const glowSprites = {};
function glowSprite(kind) {
  if (glowSprites[kind]) return glowSprites[kind];
  const stops = kind === 'warm' ? ['rgba(255,205,120,1)', 'rgba(255,190,90,0)']
              : kind === 'cool' ? ['rgba(215,230,255,1)', 'rgba(210,225,255,0)']
              : ['rgba(255,240,200,1)', 'rgba(255,236,190,0)'];
  const c = makeSprite(256, 256, 1, g => {
    const gr = g.createRadialGradient(128, 128, 4, 128, 128, 128);
    gr.addColorStop(0, stops[0]); gr.addColorStop(1, stops[1]);
    g.fillStyle = gr; g.fillRect(0, 0, 256, 256);
  });
  glowSprites[kind] = c;
  return c;
}
function drawGlow(kind, x, y, rx, ry, alpha) {
  if (alpha <= 0.01) return;
  ctx.globalAlpha = Math.min(1, alpha);
  ctx.drawImage(glowSprite(kind), x - rx, y - ry, rx * 2, ry * 2);
  ctx.globalAlpha = 1;
}
const layerCache = {};
function drawCachedLayer(name, par, margin, drawFn) {
  const S = DPR * VIEW;
  const key = [Math.round(W), Math.round(H), phaseName() === 'night' ? 1 : 0,
               Math.round(S * 100)].join('|');
  let L = layerCache[name];
  let dx = L ? -(state.camX - L.cam) * par : 0;
  if (!L || L.key !== key || sceneryDirty || Math.abs(dx) > margin * 0.75) {
    const w = W + margin * 2;
    const c = document.createElement('canvas');
    c.width = Math.round(w * S); c.height = Math.round(H * S);
    const g = c.getContext('2d');
    g.setTransform(S, 0, 0, S, margin * S, 0);
    const saved = ctx; ctx = g;
    try { drawFn(margin); } finally { ctx = saved; }
    L = layerCache[name] = { canvas: c, cam: state.camX, key };
    dx = 0;
  }
  ctx.drawImage(L.canvas, -margin + dx, 0, W + margin * 2, H);
}
const bumpCache = new Map();
function bumpsFor(seed) {
  let b = bumpCache.get(seed);
  if (!b) {
    if (bumpCache.size > 500) bumpCache.clear();
    const rnd = mulberry(seed);
    b = new Float32Array(14);
    for (let i = 0; i < 14; i++) b[i] = 0.9 + rnd() * 0.17;
    bumpCache.set(seed, b);
  }
  return b;
}
function lumpyPath(x, y, r, seed, squash = 0, flat = 0.82) {
  const n = 14, bumps = bumpsFor(seed);
  const yScale = flat * (1 - squash);
  ctx.beginPath();
  let firstMx = 0, firstMy = 0, p0x = 0, p0y = 0;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * TAU, rr = r * bumps[i];
    const px = x + Math.cos(a) * rr, py = y + Math.sin(a) * rr * yScale;
    const nIdx = (i + 1) % n, na = (nIdx / n) * TAU, nrr = r * bumps[nIdx];
    const mx = (px + x + Math.cos(na) * nrr) / 2;
    const my = (py + y + Math.sin(na) * nrr * yScale) / 2;
    if (i === 0) { ctx.moveTo(mx, my); firstMx = mx; firstMy = my; p0x = px; p0y = py; }
    else ctx.quadraticCurveTo(px, py, mx, my);
  }
  ctx.quadraticCurveTo(p0x, p0y, firstMx, firstMy);
  ctx.closePath();
}
function snowBallFillRaw(x, y, r, seed, squash = 0, flat = 0.82, cheap = false) {
  const night = phaseName() === 'night';
  if (cheap) {   // chunks / pile lumps: flat fill, no gradient or clip
    lumpyPath(x, y, r, seed, squash, flat);
    ctx.fillStyle = night ? '#c3d2ec' : '#f2f7fd';
    ctx.fill();
    return;
  }
  const sun = sunInfo(), wm = weatherMix();
  const lx = x - sun.azim * r * 0.55 * wm.direct - r * 0.2;
  const ly = y - r * (0.35 + Math.max(0, sun.elev) * 0.4);
  const g = ctx.createRadialGradient(lx, ly, r * 0.1, x, y, r * 1.25);
  g.addColorStop(0, night ? '#e8eefc' : '#ffffff');
  g.addColorStop(0.65, night ? '#b9c6e4' : '#eef4fb');
  g.addColorStop(1, night ? '#7e90b8' : '#c3d4e8');
  lumpyPath(x, y, r, seed, squash, flat);
  ctx.fillStyle = g; ctx.fill();
  // soft blue shadow crescent at base
  ctx.save(); ctx.clip();
  ctx.fillStyle = night ? 'rgba(70,90,140,.35)' : 'rgba(120,160,210,.28)';
  ctx.beginPath();
  ctx.ellipse(x, y + r * flat * 0.72, r * 0.95, r * 0.34, 0, 0, TAU); ctx.fill();
  ctx.restore();
}
/* Balls/snowman layers are cached sprites per seed (lumpy shape + shading
   baked in); only squashing balls draw directly. */
const ballSprites = new Map();
function snowBallFill(x, y, r, seed, squash = 0, flat = 0.82, cheap = false) {
  if (cheap || squash > 0.05) { snowBallFillRaw(x, y, r, seed, squash, flat, cheap); return; }
  const key = seed + '|' + (phaseName() === 'night' ? 1 : 0) + '|' + Math.round(flat * 50);
  let spr = ballSprites.get(key);
  if (!spr) {
    if (ballSprites.size > 220) ballSprites.clear();
    spr = makeSprite(115, 115, 2, () => snowBallFillRaw(57.5, 57.5, 50, seed, 0, flat));
    ballSprites.set(key, spr);
  }
  const d = r * 2.3;
  ctx.drawImage(spr, x - d / 2, y - d / 2, d, d);
}
function drawShadow(x, y, w, alpha = 0.22) {
  const sun = sunInfo(), wm = weatherMix();
  const len = clamp(1.6 - Math.max(0, sun.elev), 0.5, 1.8);
  ctx.fillStyle = `rgba(40,60,100,${alpha * (0.35 + wm.direct * 0.65)})`;
  ctx.beginPath();
  ctx.ellipse(x - state.camX + sun.azim * w * 0.55 * len, y + 3, w * len * 0.62, w * 0.16, 0, 0, TAU);
  ctx.fill();
}
const SKY_STOPS = [
  [0.0,  ['#0b1530', '#16264d', '#24365e']],
  [0.22, ['#2c3e63', '#7a6a8a', '#e8a37c']],
  [0.3,  ['#7fb2dd', '#c9ddef', '#f6e3c8']],
  [0.5,  ['#6fb1e8', '#bcdcf5', '#eef6fd']],
  [0.68, ['#6d8fc4', '#c9b8c9', '#f2c49b']],
  [0.78, ['#3a4470', '#8a5f7d', '#e88a5f']],
  [0.86, ['#141f3d', '#22335c', '#31497a']],
  [1.0,  ['#0b1530', '#16264d', '#24365e']],
].map(([t, cols]) => [t, cols.map(c =>
  [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16)])]);
let skyCache = { key: '', cols: null, grad: null, gradKey: '' };
function skyColours() {
  const t = state.dayT, wm = weatherMix();
  const key = Math.round(t * 480) + '|' + Math.round(wm.cloud * 40);
  if (skyCache.key === key) return skyCache.cols;
  let a = SKY_STOPS[0], b = SKY_STOPS[SKY_STOPS.length - 1];
  for (let i = 0; i < SKY_STOPS.length - 1; i++)
    if (t >= SKY_STOPS[i][0] && t <= SKY_STOPS[i + 1][0]) { a = SKY_STOPS[i]; b = SKY_STOPS[i + 1]; break; }
  const f = clamp((t - a[0]) / Math.max(0.001, b[0] - a[0]), 0, 1);
  const cc = wm.cloud * 0.55;
  const mix = (A, B) => {
    const grey = (A[0] + A[1] + A[2]) / 3, greyB = (B[0] + B[1] + B[2]) / 3;
    const g = lerp(grey, greyB, f);
    return `rgb(${lerp(lerp(A[0], B[0], f), g, cc)|0},${lerp(lerp(A[1], B[1], f), g, cc)|0},${lerp(lerp(A[2], B[2], f), g, cc)|0})`;
  };
  skyCache = { key, cols: [mix(a[1][0], b[1][0]), mix(a[1][1], b[1][1]), mix(a[1][2], b[1][2])],
               grad: null, gradKey: '' };
  return skyCache.cols;
}

const stars = Array.from({ length: 170 }, (_, i) => {
  const r = mulberry(i * 77 + 5);
  return { x: r(), y: r() * 0.55, r: 0.6 + r() * 1.5, ph: r() * TAU };
});
const cloudSeeds = Array.from({ length: 12 }, (_, i) => {
  const r = mulberry(i * 131 + 7);
  return { x: r(), y: r(), s: 0.7 + r() * 1.1 };
});
function drawSky() {
  const [c1, c2, c3] = skyColours();
  const gKey = skyCache.key + '|' + Math.round(H);
  if (skyCache.gradKey !== gKey) {
    const g = ctx.createLinearGradient(0, 0, 0, H);
    g.addColorStop(0, c1); g.addColorStop(0.55, c2); g.addColorStop(1, c3);
    skyCache.grad = g; skyCache.gradKey = gKey;
  }
  ctx.fillStyle = skyCache.grad; ctx.fillRect(0, 0, W, H);
  const sun = sunInfo(), wm = weatherMix(), phase = phaseName();
  const nightness = clamp(-sun.elev * 2.2, 0, 1) * (1 - wm.cloud * 0.75);
  if (nightness > 0.03) {
    // stars batched into 3 twinkle buckets (3 fills instead of 170)
    for (let bucket = 0; bucket < 3; bucket++) {
      ctx.fillStyle = `rgba(255,255,255,${nightness * (0.35 + bucket * 0.3)})`;
      ctx.beginPath();
      for (let i = bucket; i < stars.length; i += 3) {
        const s = stars[i];
        const tw = 0.55 + 0.45 * Math.sin(state.time * 1.6 + s.ph);
        if (tw < 0.25 + bucket * 0.22) continue;
        ctx.moveTo(s.x * W + s.r, s.y * H);
        ctx.arc(s.x * W, s.y * H, s.r, 0, TAU);
      }
      ctx.fill();
    }
    // aurora
    if (nightness > 0.45 && wm.cloud < 0.45) {
      const t = state.time * 0.22;
      for (let band = 0; band < QUALITY.auroraBands; band++) {
        ctx.beginPath();
        for (let x = 0; x <= W; x += 36) {
          const y = H * (0.1 + band * 0.055)
            + Math.sin(x * 0.004 + t * 3 + band * 1.7) * 26
            + Math.sin(x * 0.011 - t * 2) * 10;
          x === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
        }
        ctx.strokeStyle = `rgba(${90 + band * 30},255,${180 - band * 30},${0.13 * nightness})`;
        ctx.lineWidth = 22 - band * 5; ctx.lineCap = 'round'; ctx.stroke();
      }
    }
  }
  // sun / moon (pre-rendered glow sprite, no per-frame gradient)
  const cx = W * (0.5 - sun.azim * 0.38), cy = H * 0.62 - Math.max(-0.25, sun.elev) * H * 0.5;
  if (sun.elev > -0.12) {
    drawGlow('sun', cx, cy, 200, 200, 0.75 * wm.direct + 0.1);
    ctx.fillStyle = phase === 'sunrise' || phase === 'dusk' ? '#ffb26b' : '#fff3cf';
    ctx.beginPath(); ctx.arc(cx, cy, 30, 0, TAU); ctx.fill();
  } else {
    const mx = W * 0.78, my = H * 0.16;
    drawGlow('cool', mx, my, 140, 140, 0.5 * (1 - wm.cloud * 0.7));
    ctx.fillStyle = '#eef2fb';
    ctx.beginPath(); ctx.arc(mx, my, 24, 0, TAU); ctx.fill();
    ctx.fillStyle = 'rgba(160,175,205,.55)';
    ctx.beginPath();
    for (const [dx, dy, r] of [[-7, -4, 5], [6, 6, 4], [9, -8, 3]]) {
      ctx.moveTo(mx + dx + r, my + dy);
      ctx.arc(mx + dx, my + dy, r, 0, TAU);
    }
    ctx.fill();
  }
  // clouds: precomputed seeds, one batched path
  const cloudN = Math.floor(3 + wm.cloud * 9);
  ctx.fillStyle = phase === 'night' ? 'rgba(30,42,70,.75)' : 'rgba(255,255,255,.8)';
  const speed = 4 + wm.wind * 26;
  ctx.beginPath();
  for (let i = 0; i < cloudN; i++) {
    const c = cloudSeeds[i];
    const x = ((c.x * (W + 420) + state.time * speed) % (W + 420)) - 210;
    const y = 26 + c.y * H * 0.24, sc = c.s;
    ctx.moveTo(x + 74 * sc, y);
    ctx.ellipse(x, y, 74 * sc, 20 * sc, 0, 0, TAU);
    ctx.moveTo(x - 42 * sc + 48 * sc, y + 6 * sc);
    ctx.ellipse(x - 42 * sc, y + 6 * sc, 48 * sc, 15 * sc, 0, 0, TAU);
    ctx.moveTo(x + 46 * sc + 52 * sc, y + 5 * sc);
    ctx.ellipse(x + 46 * sc, y + 5 * sc, 52 * sc, 16 * sc, 0, 0, TAU);
  }
  ctx.fill();
}
function drawMountainsRaw(margin) {
  const par = state.camX * 0.25, base = groundBaseY() + 26;
  const night = phaseName() === 'night';
  for (const [off, col, hgt] of [[0, night ? '#22335c' : '#8fb4d9', 300],
                                 [420, night ? '#2b4068' : '#a9c8e6', 220]]) {
    ctx.fillStyle = col;
    ctx.beginPath(); ctx.moveTo(-margin - 60, base);
    for (let x = -margin - 60; x <= W + margin + 60; x += 30) {
      const wx = x + par + off;
      const y = base - (Math.abs(Math.sin(wx * 0.0021)) * hgt
                        + Math.sin(wx * 0.007) * 26);
      ctx.lineTo(x, y);
    }
    ctx.lineTo(W + margin + 60, base); ctx.closePath(); ctx.fill();
    // snowy caps, batched into one path
    ctx.fillStyle = night ? 'rgba(220,232,250,.85)' : 'rgba(255,255,255,.95)';
    ctx.beginPath();
    for (let x = -margin - 60; x <= W + margin + 60; x += 30) {
      const wx = x + par + off;
      const y = base - (Math.abs(Math.sin(wx * 0.0021)) * hgt + Math.sin(wx * 0.007) * 26);
      if (y < base - hgt * 0.72) {
        ctx.moveTo(x - 17, y + 20); ctx.lineTo(x, y); ctx.lineTo(x + 17, y + 20);
        ctx.lineTo(x + 6, y + 14); ctx.lineTo(x, y + 21); ctx.lineTo(x - 7, y + 13);
        ctx.closePath();
      }
    }
    ctx.fill();
  }
}
function drawMountains() { drawCachedLayer('mountains', 0.25, 340, drawMountainsRaw); }

/* Pine trees are pre-rendered sprites (dark + light), blitted per tree. */
const pineSprites = {};
function drawPineRaw(x, y, s, dark) {
  ctx.fillStyle = '#5b3a1e';
  ctx.fillRect(x - 3 * s, y - 16 * s, 6 * s, 16 * s);
  const greens = dark ? ['#173d2a', '#1d4d34', '#256142'] : ['#1e5c3d', '#27754e', '#31915f'];
  for (let i = 0; i < 3; i++) {
    const wdt = (46 - i * 11) * s, top = y - (34 + i * 30) * s;
    ctx.fillStyle = greens[i];
    ctx.beginPath();
    ctx.moveTo(x - wdt / 2, top + 34 * s); ctx.lineTo(x, top); ctx.lineTo(x + wdt / 2, top + 34 * s);
    ctx.closePath(); ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,.85)';
    ctx.beginPath();
    ctx.moveTo(x - wdt * 0.3, top + 17 * s); ctx.lineTo(x, top); ctx.lineTo(x + wdt * 0.3, top + 17 * s);
    ctx.lineTo(x + wdt * 0.12, top + 13 * s); ctx.lineTo(x, top + 19 * s); ctx.lineTo(x - wdt * 0.12, top + 13 * s);
    ctx.closePath(); ctx.fill();
  }
}
function drawPine(x, y, s, dark) {
  const kind = dark ? 'dark' : 'light';
  if (!pineSprites[kind]) {
    // logical bounds 56x104 at s=1, rendered at 3x for crisp scaling
    pineSprites[kind] = makeSprite(56, 104, 3, () => {
      ctx.translate(28, 104);
      drawPineRaw(0, 0, 1, dark);
    });
  }
  ctx.drawImage(pineSprites[kind], x - 28 * s, y - 104 * s, 56 * s, 104 * s);
}
const forestTrees = Array.from({ length: 46 }, (_, i) => {
  const r = mulberry(i * 57 + 3);
  return { wx: i * 96 + r() * 50, dy: r() * 16, s: 0.75 + r() * 0.8 };
});
function drawForestRaw(margin) {
  const par = state.camX * 0.55, base = groundBaseY() + 30;
  const night = phaseName() === 'night';
  const period = W + 240;
  for (const shift of [-period, 0, period]) {
    for (const t of forestTrees) {
      const x = t.wx - par % (46 * 96);
      const xx = ((x % period) + period) % period - 120 + shift;
      if (xx < -margin - 80 || xx > W + margin + 80) continue;
      drawPine(xx, base + t.dy, t.s, night);
    }
  }
}
function drawForest() { drawCachedLayer('forest', 0.55, 300, drawForestRaw); }

function drawCabinStatic(x, gy, night) {
  const bw = 300, bh = 168, bx = x - bw / 2, by = gy - bh;
  // stone foundation
  ctx.fillStyle = '#6b7280'; ctx.fillRect(bx - 6, gy - 22, bw + 12, 24);
  ctx.fillStyle = 'rgba(255,255,255,.18)';
  for (let i = 0; i < 9; i++) ctx.fillRect(bx + i * 34 + 4, gy - 18, 24, 7);
  // log walls
  const logH = 15;
  for (let i = 0; i < bh / logH; i++) {
    const ly = by + i * logH;
    const g = ctx.createLinearGradient(0, ly, 0, ly + logH);
    g.addColorStop(0, '#9a6a3d'); g.addColorStop(0.5, '#7c5228'); g.addColorStop(1, '#5d3c1c');
    ctx.fillStyle = g; ctx.fillRect(bx, ly, bw, logH - 2);
    ctx.fillStyle = 'rgba(240,230,210,.55)';           // chinking
    ctx.fillRect(bx, ly + logH - 3, bw, 2);
    // protruding log ends with growth rings
    for (const ex of [bx - 9, bx + bw + 9]) {
      ctx.fillStyle = '#c9a06a';
      ctx.beginPath(); ctx.arc(ex, ly + logH / 2 - 1, 7.5, 0, TAU); ctx.fill();
      ctx.strokeStyle = '#8a6535'; ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.arc(ex, ly + logH / 2 - 1, 4.6, 0, TAU); ctx.stroke();
      ctx.beginPath(); ctx.arc(ex, ly + logH / 2 - 1, 2, 0, TAU); ctx.stroke();
    }
  }
  // roof (shingles + snow load + icicles)
  const roofY = by - 86;
  ctx.fillStyle = '#4a3220';
  ctx.beginPath();
  ctx.moveTo(bx - 42, by + 6); ctx.lineTo(x, roofY); ctx.lineTo(bx + bw + 42, by + 6);
  ctx.lineTo(bx + bw + 26, by + 20); ctx.lineTo(x, roofY + 16); ctx.lineTo(bx - 26, by + 20);
  ctx.closePath(); ctx.fill();
  ctx.strokeStyle = 'rgba(0,0,0,.35)'; ctx.lineWidth = 2;
  for (let i = 1; i < 5; i++) {
    const t = i / 5;
    ctx.beginPath();
    ctx.moveTo(lerp(bx - 42, x, t), lerp(by + 6, roofY, t) + 4);
    ctx.lineTo(lerp(bx + bw + 42, x, t), lerp(by + 6, roofY, t) + 4);
    ctx.stroke();
  }
  ctx.fillStyle = night ? '#dbe7fa' : '#ffffff';
  ctx.beginPath();
  ctx.moveTo(bx - 44, by + 2); ctx.lineTo(x, roofY - 4); ctx.lineTo(bx + bw + 44, by + 2);
  ctx.lineTo(bx + bw + 30, by + 10); ctx.lineTo(x, roofY + 12); ctx.lineTo(bx - 30, by + 10);
  ctx.closePath(); ctx.fill();
  ctx.fillStyle = 'rgba(190,225,255,.9)';
  for (let i = 0; i < 12; i++) {
    const ix = bx - 30 + i * 31, len = 12 + (i * 37 % 20);
    ctx.beginPath();
    ctx.moveTo(ix - 3.4, by + 8); ctx.lineTo(ix + 3.4, by + 8); ctx.lineTo(ix, by + 8 + len);
    ctx.closePath(); ctx.fill();
  }
  // stone chimney + smoke
  const chx = bx + bw - 62;
  ctx.fillStyle = '#7a7f8a'; ctx.fillRect(chx, roofY - 34, 34, 92);
  ctx.fillStyle = 'rgba(255,255,255,.2)';
  for (let i = 0; i < 5; i++) ctx.fillRect(chx + 3 + (i % 2) * 15, roofY - 26 + i * 17, 13, 8);
  ctx.fillStyle = '#ffffff'; ctx.fillRect(chx - 3, roofY - 40, 40, 9);
  // window with warm light + curtains
  const winX = bx + 42, winY = by + 52;
  ctx.fillStyle = '#3f2a16'; ctx.fillRect(winX - 5, winY - 5, 78, 74);
  ctx.fillStyle = night ? '#ffca7a' : '#bfe0f2'; ctx.fillRect(winX, winY, 68, 64);
  ctx.fillStyle = 'rgba(180,60,50,.85)';
  ctx.fillRect(winX, winY, 15, 64); ctx.fillRect(winX + 53, winY, 15, 64);
  ctx.strokeStyle = '#3f2a16'; ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(winX + 34, winY); ctx.lineTo(winX + 34, winY + 64);
  ctx.moveTo(winX, winY + 32); ctx.lineTo(winX + 68, winY + 32); ctx.stroke();
  ctx.fillStyle = '#fff'; ctx.fillRect(winX - 8, winY + 66, 84, 7);
  // plank door + wreath + lantern
  const doorX = bx + bw - 118, doorY = gy - 118;
  ctx.fillStyle = '#5d3c1c'; ctx.fillRect(doorX, doorY, 62, 118);
  ctx.strokeStyle = 'rgba(0,0,0,.4)'; ctx.lineWidth = 2;
  for (let i = 1; i < 4; i++) {
    ctx.beginPath(); ctx.moveTo(doorX + i * 15.5, doorY);
    ctx.lineTo(doorX + i * 15.5, doorY + 118); ctx.stroke();
  }
  ctx.fillStyle = '#d9a441';
  ctx.beginPath(); ctx.arc(doorX + 52, doorY + 62, 4.5, 0, TAU); ctx.fill();
  ctx.strokeStyle = '#1e6b3a'; ctx.lineWidth = 8;
  ctx.beginPath(); ctx.arc(doorX + 31, doorY + 34, 15, 0, TAU); ctx.stroke();
  ctx.fillStyle = '#e63b2e';
  for (let i = 0; i < 6; i++) {
    const a = i / 6 * TAU;
    ctx.beginPath();
    ctx.arc(doorX + 31 + Math.cos(a) * 15, doorY + 34 + Math.sin(a) * 15, 3, 0, TAU); ctx.fill();
  }
  ctx.fillStyle = '#2c3a4f'; ctx.fillRect(doorX - 29, doorY + 14, 14, 22);
  ctx.fillStyle = night ? '#ffd98a' : '#cfe6f5'; ctx.fillRect(doorX - 26, doorY + 17, 8, 16);
  // firewood stack
  for (let row = 0; row < 3; row++)
    for (let i = 0; i < 5 - row; i++) {
      const fx = bx + bw + 26 + i * 17 + row * 8, fy = gy - 12 - row * 15;
      ctx.fillStyle = '#8a5a30';
      ctx.beginPath(); ctx.arc(fx, fy, 8, 0, TAU); ctx.fill();
      ctx.fillStyle = '#d9b47e';
      ctx.beginPath(); ctx.arc(fx, fy, 5.4, 0, TAU); ctx.fill();
    }
  ctx.fillStyle = 'rgba(255,255,255,.9)';
  ctx.beginPath(); ctx.ellipse(bx + bw + 62, gy - 52, 48, 9, 0, 0, TAU); ctx.fill();
}
const cabinSprites = {};
function drawCabin(wx) {
  const x = wx - state.camX, gy = groundY(wx) + 6;
  if (x < -420 || x > W + 420) return;
  const night = phaseName() === 'night' || phaseName() === 'dusk';
  drawShadow(wx, gy, 190, 0.26);
  if (night) {   // warm glows (sprite) behind the cabin body
    drawGlow('warm', x - 74, gy - 84, 135, 125, 0.5);
    drawGlow('warm', x + 10, gy - 92, 80, 80, 0.6);
  }
  const S = Math.min(2, Math.max(1, DPR * VIEW));
  const key = (night ? 'n' : 'd') + Math.round(S * 20);
  if (!cabinSprites[key] || sceneryDirty) {
    cabinSprites[key] = makeSprite(480, 310, S, () => {
      ctx.translate(215, 300);
      drawCabinStatic(0, 0, night);
    });
  }
  ctx.drawImage(cabinSprites[key], x - 215, gy - 300, 480, 310);
  // chimney smoke (animated, cheap circles)
  const chx = x + 88, roofY = gy - 254;
  for (let i = 0; i < 7; i++) {
    const pp = ((state.time * 0.14 + i / 7) % 1);
    const sx = chx + 17 + Math.sin(pp * 6 + i) * 9 + state.windGust * pp * 90;
    const sy = roofY - 44 - pp * 120;
    ctx.fillStyle = `rgba(235,240,248,${0.34 * (1 - pp)})`;
    ctx.beginPath(); ctx.arc(sx, sy, 7 + pp * 22, 0, TAU); ctx.fill();
  }
}
const decorLights = Array.from({ length: 26 }, (_, i) => {
  const r = mulberry(i * 41 + 9);
  const up = 40 + r() * 190;
  return { up, dx: (r() * 2 - 1) * (up / 230 * 62), col: i % 5, ph: i * 1.7 };
});
const DECOR_COLS = ['#e63b2e', '#f59e0b', '#6fd3ff', '#ec4899', '#7ee787'];
function drawDecorTree(wx) {
  const x = wx - state.camX, gy = groundY(wx) + 4;
  if (x < -160 || x > W + 160) return;
  drawShadow(wx, gy, 90);
  drawPine(x, gy, 2.5, phaseName() === 'night');
  const t = state.time * 3, day = phaseName() === 'day';
  for (const L of decorLights) {
    const tw = 0.55 + 0.45 * Math.sin(t + L.ph);
    ctx.fillStyle = DECOR_COLS[L.col];
    ctx.globalAlpha = day ? 0.75 : tw;
    ctx.beginPath(); ctx.arc(x + L.dx, gy - L.up, 4.2, 0, TAU); ctx.fill();
  }
  ctx.globalAlpha = 1;
  ctx.fillStyle = '#ffd166';
  ctx.save(); ctx.translate(x, gy - 252);
  ctx.beginPath();
  for (let i = 0; i < 10; i++) {
    const a = i / 10 * TAU - Math.PI / 2, rr = i % 2 ? 6 : 14;
    ctx[i ? 'lineTo' : 'moveTo'](Math.cos(a) * rr, Math.sin(a) * rr);
  }
  ctx.closePath(); ctx.fill(); ctx.restore();
}
function drawLamp(wx) {
  const x = wx - state.camX, gy = groundY(wx) + 4;
  if (x < -140 || x > W + 140) return;
  const night = phaseName() === 'night' || phaseName() === 'dusk';
  if (night) {
    drawGlow('warm', x, gy - 128, 125, 125, 0.75);
    drawGlow('warm', x, gy + 10, 105, 24, 0.4);   // warm pool on snow
  }
  ctx.fillStyle = '#2c3a4f'; ctx.fillRect(x - 3, gy - 138, 6, 138);
  ctx.fillRect(x - 13, gy - 152, 26, 8);
  ctx.fillStyle = night ? '#ffe1a0' : '#d7ecf8';
  ctx.beginPath(); ctx.arc(x, gy - 128, 11, 0, TAU); ctx.fill();
  ctx.fillStyle = '#fff';
  ctx.beginPath(); ctx.ellipse(x, gy - 152, 17, 6, 0, 0, TAU); ctx.fill();
}
function drawFence() {
  const night = phaseName() === 'night';
  // batched: one path for wood, one for snow caps
  ctx.fillStyle = night ? '#4a3826' : '#7c5a36';
  ctx.beginPath();
  const caps = [];
  for (let wx = 120; wx < WORLD_W; wx += 92) {
    if (wx > 380 && wx < 900) continue;           // cabin clearing
    const x = wx - state.camX;
    if (x < -60 || x > W + 60) continue;
    const gy = groundY(wx) + 8;
    ctx.rect(x - 4, gy - 52, 8, 54);
    ctx.rect(x - 4, gy - 46, 92, 7);
    ctx.rect(x - 4, gy - 26, 92, 7);
    caps.push(x, gy);
  }
  ctx.fill();
  ctx.fillStyle = 'rgba(255,255,255,.9)';
  ctx.beginPath();
  for (let i = 0; i < caps.length; i += 2) ctx.rect(caps[i] - 5, caps[i + 1] - 56, 10, 6);
  ctx.fill();
}
const sparklePts = Array.from({ length: 90 }, (_, i) => {
  const r = mulberry(i * 97 + 13);
  return { wx: r() * WORLD_W, dy: 4 + r() * 60, ph: i * 2.3 };
});
let groundGradCache = { key: '', grad: null };
function drawGround() {
  const phase = phaseName(), night = phase === 'night';
  const wm = weatherMix(), sun = sunInfo();
  ctx.beginPath(); ctx.moveTo(-4, H + 4);
  for (let sx = -4; sx <= W + 16; sx += 16) ctx.lineTo(sx, groundY(sx + state.camX));
  ctx.lineTo(W + 4, H + 4); ctx.closePath();
  const gKey = phase + '|' + Math.round(H) + '|' + (SHORT ? 1 : 0);
  if (groundGradCache.key !== gKey) {
    const g = ctx.createLinearGradient(0, groundBaseY() - 60, 0, H);
    if (night) { g.addColorStop(0, '#c9d7f2'); g.addColorStop(1, '#7e97c4'); }
    else if (phase === 'dusk' || phase === 'sunrise') {
      g.addColorStop(0, '#fdf0e2'); g.addColorStop(1, '#c8b8d4');
    } else { g.addColorStop(0, '#ffffff'); g.addColorStop(1, '#cfe0f2'); }
    groundGradCache = { key: gKey, grad: g };
  }
  ctx.fillStyle = groundGradCache.grad; ctx.fill();
  // specular glitter path under sun/moon (clear weather only)
  if (wm.direct > 0.35) {
    const lx = W * (0.5 - sun.azim * 0.38);
    drawGlow('sun', lx, groundBaseY() + 44, 340, 76, 0.4 * wm.direct);
    // crystal sparkles (precomputed positions, count scales with quality)
    if (QUALITY.sparkles > 0) {
      const t = state.time * 4;
      ctx.fillStyle = `rgba(255,255,255,${0.85 * wm.direct})`;
      ctx.beginPath();
      for (let i = 0; i < QUALITY.sparkles; i++) {
        const sp = sparklePts[i], sx = sp.wx - state.camX;
        if (sx < 0 || sx > W) continue;
        if (Math.sin(t + sp.ph) > 0.86) {
          const sy = groundY(sp.wx) + sp.dy;
          ctx.moveTo(sx + 1.8, sy);
          ctx.arc(sx, sy, 1.8, 0, TAU);
        }
      }
      ctx.fill();
    }
  }
  // warm cabin light pool
  if (phase === 'night' || phase === 'dusk') {
    const cx = 640 - state.camX;
    if (cx > -300 && cx < W + 300)
      drawGlow('warm', cx, groundY(640) + 14, 260, 46, 0.32);
  }
}

const textWidthCache = new Map();
function textWidth(text, font) {
  const key = font + '|' + text;
  let w = textWidthCache.get(key);
  if (w === undefined) {
    if (textWidthCache.size > 200) textWidthCache.clear();
    ctx.font = font;
    w = ctx.measureText(text).width;
    textWidthCache.set(key, w);
  }
  return w;
}
function drawCharacter(c, isMe) {
  const x = c.x - state.camX, gy = groundY(c.x);
  if (x < -110 || x > W + 110) return;
  const av = c.avatar || myAvatar, ch = charOf(av);
  const pose = c.pose || 'idle', facing = c.facing || 1;
  const walking = pose === 'walk' || pose === 'carrywalk';
  const wp = c.walkPhase || 0;
  let bob = walking ? Math.abs(Math.sin(wp)) * 4 : Math.sin(state.time * 2 + c.x) * 1.2;
  let crouch = pose === 'crouch' ? 26 : 0;
  let lean = walking ? facing * 0.08 : 0;
  let jumpY = 0, spin = 0, shakeX = 0;
  // stacking stretch: tiptoe up when the hand reaches past normal carry height
  const carryLift = c.handLift || 104;
  const tiptoe = (pose === 'carry' || pose === 'carrywalk')
    ? clamp((carryLift - 138) * 0.45, 0, 26) : 0;
  jumpY += tiptoe;
  if (c.reactT > 0) {
    const p = 1 - c.reactT / 0.9;
    if (c.react === 'jump') jumpY = Math.sin(p * Math.PI) * 34;
    else if (c.react === 'duck') crouch += Math.sin(p * Math.PI) * 22;
    else if (c.react === 'spin') spin = p * TAU;
    else if (c.react === 'shake') shakeX = Math.sin(p * 28) * 4;
  }
  drawShadow(c.x, gy + 2, 34);
  ctx.save();
  ctx.translate(x + shakeX, gy - bob - jumpY);
  ctx.rotate(lean + spin);
  ctx.scale(facing, 1);
  const hipY = -46 + crouch, shoulderY = -84 + crouch * 1.25;
  // legs / boots
  ctx.strokeStyle = '#33415c'; ctx.lineWidth = 11; ctx.lineCap = 'round';
  const legSwing = walking ? Math.sin(wp) * 17 : 7;
  const legLift = pose === 'crouch' ? 4 : 0;
  for (const s of [-1, 1]) {
    const fx = s * legSwing * (walking ? 1 : 0.55);
    const fy = walking && s * Math.sin(wp) > 0 ? -Math.abs(Math.cos(wp)) * 9 : 0;
    ctx.beginPath(); ctx.moveTo(0, hipY);
    ctx.lineTo(fx * 0.6, (hipY + fy) / 2 - legLift); ctx.lineTo(fx, fy - legLift);
    ctx.stroke();
    ctx.fillStyle = '#26324a';   // boot
    ctx.beginPath(); ctx.ellipse(fx + 5, fy - 2 - legLift, 10, 5.5, 0, 0, TAU); ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,.85)';
    ctx.beginPath(); ctx.ellipse(fx + 5, fy - 6 - legLift, 9, 3, 0, 0, TAU); ctx.fill();
  }
  // coat body
  ctx.fillStyle = av.coat || '#1d8fe0';
  ctx.beginPath();
  ctx.moveTo(-19, hipY + 8);
  ctx.quadraticCurveTo(-22, shoulderY + 6, -13, shoulderY - 4);
  ctx.lineTo(13, shoulderY - 4);
  ctx.quadraticCurveTo(22, shoulderY + 6, 19, hipY + 8);
  ctx.quadraticCurveTo(0, hipY + 16, -19, hipY + 8);
  ctx.closePath(); ctx.fill();
  ctx.fillStyle = 'rgba(255,255,255,.22)';
  ctx.fillRect(-19, hipY + 2, 38, 6);                    // fur trim
  ctx.fillStyle = 'rgba(0,0,0,.18)';
  ctx.fillRect(-2, shoulderY - 2, 4, hipY - shoulderY + 8);
  // arms by pose
  ctx.strokeStyle = av.coat || '#1d8fe0'; ctx.lineWidth = 10;
  const armSwing = walking ? Math.sin(wp) * 15 : Math.sin(state.time * 2 + c.x) * 3;
  let handF, handB;
  if (pose === 'crouch') { handF = [30, -26]; handB = [18, -18]; }
  else if (pose === 'carry' || pose === 'carrywalk') {
    const cr = c.carryR || (c.carry ? c.carry.r : 24);
    const spread = clamp(cr * 0.55, 12, 30);
    const hy = -carryLift + cr * 0.35 + tiptoe;   // hands cupping the ball
    handF = [20 + spread * 0.6, hy];
    handB = [20 - spread * 0.6, hy + 7];
  }
  else if (pose === 'throw') {
    const p = 1 - (c.throwAnim || 0) / 0.45;
    const a = lerp(-2.4, 0.7, Math.min(1, p * 1.4));
    handF = [Math.cos(a) * 34, shoulderY + 8 + Math.sin(a) * 34];
    handB = [-16, shoulderY + 26];
  } else if (pose === 'brush' || c.react === 'wave' && c.reactT > 0) {
    const w = Math.sin(state.time * 18) * 13;
    handF = [22 + w, shoulderY - 22]; handB = [-15, shoulderY + 26];
  } else { handF = [armSwing + 8, shoulderY + 34]; handB = [-armSwing - 8, shoulderY + 34]; }
  for (const [hx, hy] of [handB, handF]) {
    ctx.beginPath(); ctx.moveTo(0, shoulderY + 8);
    ctx.quadraticCurveTo(hx * 0.55, (shoulderY + hy) / 2 + 8, hx, hy); ctx.stroke();
    ctx.fillStyle = av.scarf || '#e63b2e';               // mitten
    ctx.beginPath(); ctx.arc(hx, hy, 7.5, 0, TAU); ctx.fill();
  }
  // scarf
  ctx.fillStyle = av.scarf || '#e63b2e';
  ctx.beginPath(); ctx.ellipse(0, shoulderY - 2, 16, 7.5, 0, 0, TAU); ctx.fill();
  const scarfWave = Math.sin(state.time * 4 + c.x) * 4 - state.windGust * 9;
  ctx.beginPath();
  ctx.moveTo(-12, shoulderY + 2);
  ctx.quadraticCurveTo(-20 + scarfWave, shoulderY + 22, -15 + scarfWave, shoulderY + 36);
  ctx.lineTo(-5 + scarfWave, shoulderY + 36);
  ctx.quadraticCurveTo(-7, shoulderY + 18, -4, shoulderY + 4);
  ctx.closePath(); ctx.fill();
  // head
  const headY = shoulderY - 24;
  if (ch.ears === 'long') {
    ctx.fillStyle = ch.skin;
    for (const s of [-1, 1]) {
      ctx.beginPath(); ctx.ellipse(s * 9, headY - 30, 6, 19, s * 0.18, 0, TAU); ctx.fill();
      ctx.fillStyle = '#f9a8c9';
      ctx.beginPath(); ctx.ellipse(s * 9, headY - 30, 3, 13, s * 0.18, 0, TAU); ctx.fill();
      ctx.fillStyle = ch.skin;
    }
  } else if (ch.ears) {
    ctx.fillStyle = ch.hair;
    for (const s of [-1, 1]) {
      ctx.beginPath();
      if (ch.ears === 'round') ctx.arc(s * 15, headY - 15, 8, 0, TAU);
      else { ctx.moveTo(s * 7, headY - 16); ctx.lineTo(s * 17, headY - 34); ctx.lineTo(s * 20, headY - 12); ctx.closePath(); }
      ctx.fill();
    }
  }
  ctx.fillStyle = ch.skin;
  ctx.beginPath(); ctx.arc(0, headY, 19, 0, TAU); ctx.fill();
  if (!ch.ears) {                                        // hair
    ctx.fillStyle = ch.hair;
    ctx.beginPath(); ctx.arc(0, headY - 4, 19, Math.PI * 1.02, Math.PI * 1.98); ctx.fill();
    ctx.beginPath(); ctx.ellipse(0, headY - 15, 19, 9, 0, Math.PI, TAU); ctx.fill();
  }
  // muzzle for animal characters
  if (ch.ears) {
    ctx.fillStyle = 'rgba(255,255,255,.75)';
    ctx.beginPath(); ctx.ellipse(6, headY + 7, 10, 7, 0, 0, TAU); ctx.fill();
    ctx.fillStyle = '#26324a';
    ctx.beginPath(); ctx.ellipse(12, headY + 4, 3.4, 2.6, 0, 0, TAU); ctx.fill();
  }
  // eyes look toward cursor (own) or facing (others)
  let lookX = facing * 2.4, lookY = 0;
  if (isMe) {
    lookX = clamp((pointer.worldX - c.x) * 0.01, -3.4, 3.4) * facing;
    lookY = clamp((pointer.y - (gy - 108)) * 0.012, -2.4, 2.6);
  }
  const sleepy = phaseName() === 'night' && !walking;
  for (const s of [-1, 1]) {
    const ex = s * 7 + lookX, ey = headY - 1 + lookY;
    ctx.fillStyle = '#fff';
    ctx.beginPath(); ctx.arc(ex, ey, 4.6, 0, TAU); ctx.fill();
    ctx.fillStyle = '#26324a';
    ctx.beginPath(); ctx.arc(ex + lookX * 0.45, ey + lookY * 0.4, sleepy ? 1.4 : 2.4, 0, TAU); ctx.fill();
    if (sleepy) {
      ctx.strokeStyle = ch.skin; ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(ex - 4.6, ey - 1.6); ctx.lineTo(ex + 4.6, ey - 1.6); ctx.stroke();
    }
  }
  ctx.strokeStyle = 'rgba(120,60,40,.8)'; ctx.lineWidth = 2; ctx.lineCap = 'round';
  ctx.beginPath(); ctx.arc(3, headY + 6, 6, 0.15 * Math.PI, 0.75 * Math.PI); ctx.stroke();
  ctx.fillStyle = 'rgba(244,114,182,.5)';
  ctx.beginPath(); ctx.arc(-11, headY + 6, 4.6, 0, TAU); ctx.fill();
  ctx.beginPath(); ctx.arc(14, headY + 6, 4.2, 0, TAU); ctx.fill();
  // hat
  if (av.hat === 'beanie') {
    ctx.fillStyle = av.scarf || '#e63b2e';
    ctx.beginPath(); ctx.arc(0, headY - 7, 19.5, Math.PI, TAU); ctx.fill();
    ctx.fillRect(-19.5, headY - 11, 39, 7);
    ctx.fillStyle = '#fff';
    ctx.beginPath(); ctx.arc(0, headY - 27, 6.5, 0, TAU); ctx.fill();
  } else if (av.hat === 'tophat') {
    ctx.fillStyle = '#26324a';
    ctx.fillRect(-12, headY - 46, 24, 30);
    ctx.beginPath(); ctx.ellipse(0, headY - 15, 24, 6, 0, 0, TAU); ctx.fill();
    ctx.fillStyle = av.scarf || '#e63b2e'; ctx.fillRect(-12, headY - 24, 24, 7);
  } else if (av.hat === 'earmuff') {
    ctx.strokeStyle = av.scarf || '#e63b2e'; ctx.lineWidth = 5;
    ctx.beginPath(); ctx.arc(0, headY - 3, 20, Math.PI * 1.05, Math.PI * 1.95); ctx.stroke();
    ctx.fillStyle = av.scarf || '#e63b2e';
    for (const s of [-1, 1]) { ctx.beginPath(); ctx.arc(s * 19, headY, 8, 0, TAU); ctx.fill(); }
  } else if (av.hat === 'santa') {
    ctx.fillStyle = '#e63b2e';
    ctx.beginPath();
    ctx.moveTo(-19, headY - 8);
    ctx.quadraticCurveTo(-6, headY - 42, 16, headY - 34);
    ctx.quadraticCurveTo(26, headY - 24, 18, headY - 14);
    ctx.lineTo(19, headY - 8); ctx.closePath(); ctx.fill();
    ctx.fillStyle = '#fff'; ctx.fillRect(-19, headY - 13, 38, 8);
    ctx.beginPath(); ctx.arc(19, headY - 13, 6.5, 0, TAU); ctx.fill();
  }
  ctx.restore();
  // name tag + bubble (screen space, unflipped)
  if (!isMe && c.name) {
    ctx.font = '600 13px Fredoka, sans-serif'; ctx.textAlign = 'center';
    const wdt = textWidth(c.name, ctx.font) + 18;
    ctx.fillStyle = 'rgba(13,24,43,.66)';
    ctx.beginPath(); ctx.roundRect(x - wdt / 2, gy - 168 - jumpY, wdt, 21, 10); ctx.fill();
    ctx.fillStyle = '#fff'; ctx.fillText(c.name, x, gy - 153 - jumpY);
  }
  if (c.bubbleT > 0 && c.bubble) {
    ctx.font = '700 15px Fredoka, sans-serif'; ctx.textAlign = 'center';
    const wdt = textWidth(c.bubble, ctx.font) + 22;
    const by = gy - 196 - jumpY;
    ctx.fillStyle = 'rgba(255,255,255,.95)';
    ctx.beginPath(); ctx.roundRect(x - wdt / 2, by, wdt, 27, 13); ctx.fill();
    ctx.beginPath();
    ctx.moveTo(x - 6, by + 26); ctx.lineTo(x + 6, by + 26); ctx.lineTo(x, by + 36);
    ctx.closePath(); ctx.fill();
    ctx.fillStyle = '#26324a'; ctx.fillText(c.bubble, x, by + 19);
  }
}
function drawSnowman(s) {
  const x = s.x - state.camX, gy = groundY(s.x);
  if (x < -180 || x > W + 180) return;
  drawShadow(s.x, gy + 2, s.layers[0].r * 1.15);
  let y = gy;
  const centres = [];
  s.layers.forEach((layer, i) => {
    const cy = y - layer.r * 0.78;
    centres.push({ x: x + (layer.off || 0), y: cy, r: layer.r });
    snowBallFill(x + (layer.off || 0), cy, layer.r, layer.seed, 0, 0.86);
    y -= layer.r * 1.55;
  });
  const top = centres[centres.length - 1];
  const twoBall = s.layers.length === 2;
  // stick arms (wave sometimes)
  ctx.strokeStyle = '#6b4423'; ctx.lineWidth = 5; ctx.lineCap = 'round';
  const mid = centres[Math.max(0, centres.length - 2)] || top;
  const waveA = s.wave > 0 ? Math.sin(state.time * 20) * 0.55 : 0;
  for (const side of [-1, 1]) {
    const sx = mid.x + side * mid.r * 0.82, sy = mid.y - 4;
    const ex = sx + side * 44, ey = sy - 26 + (side > 0 ? waveA * 30 : 0);
    ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(ex, ey); ctx.stroke();
    ctx.lineWidth = 3.4;
    ctx.beginPath(); ctx.moveTo(ex, ey); ctx.lineTo(ex + side * 13, ey - 11); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(ex, ey); ctx.lineTo(ex + side * 14, ey + 4); ctx.stroke();
    ctx.lineWidth = 5;
  }
  // scarf
  const scarfCol = twoBall ? '#ec4899' : '#e63b2e';
  ctx.fillStyle = scarfCol;
  ctx.beginPath(); ctx.ellipse(top.x, top.y + top.r * 0.72, top.r * 0.78, top.r * 0.24, 0, 0, TAU); ctx.fill();
  ctx.beginPath();
  ctx.moveTo(top.x + top.r * 0.4, top.y + top.r * 0.8);
  ctx.lineTo(top.x + top.r * 0.72, top.y + top.r * 1.5);
  ctx.lineTo(top.x + top.r * 0.34, top.y + top.r * 1.56);
  ctx.lineTo(top.x + top.r * 0.08, top.y + top.r * 0.86);
  ctx.closePath(); ctx.fill();
  // buttons
  ctx.fillStyle = '#26324a';
  for (let i = 0; i < centres.length - 1; i++) {
    const c = centres[i];
    for (const dy of [-0.18, 0.22]) {
      ctx.beginPath(); ctx.arc(c.x + (c.r * 0.06), c.y + c.r * dy, 4.2, 0, TAU); ctx.fill();
    }
  }
  // face: eyes + carrot follow cursor
  const lookX = clamp((pointer.worldX - s.x) * 0.012, -4.5, 4.5);
  const lookY = clamp((pointer.y - top.y) * 0.012, -3, 3.4);
  const blinking = s.blink < 0;
  const sleepy = phaseName() === 'night';
  for (const side of [-1, 1]) {
    const ex = top.x + side * top.r * 0.34 + lookX, ey = top.y - top.r * 0.22 + lookY;
    ctx.fillStyle = '#1c2739';
    ctx.beginPath();
    ctx.ellipse(ex, ey, 4.6, blinking || sleepy ? 1.2 : 5.2, 0, 0, TAU); ctx.fill();
    if (!blinking && !sleepy) {
      ctx.fillStyle = '#fff';
      ctx.beginPath(); ctx.arc(ex + 1.6, ey - 1.8, 1.6, 0, TAU); ctx.fill();
    }
  }
  // carrot nose pointing toward cursor
  const noseA = Math.atan2(lookY * 2.2, 26 + lookX * 3);
  ctx.save(); ctx.translate(top.x + lookX, top.y + top.r * 0.08 + lookY);
  ctx.rotate(noseA);
  ctx.fillStyle = '#f97316';
  ctx.beginPath();
  ctx.moveTo(0, -5.5); ctx.lineTo(top.r * 0.95, 0); ctx.lineTo(0, 5.5);
  ctx.closePath(); ctx.fill();
  ctx.strokeStyle = 'rgba(160,70,10,.6)'; ctx.lineWidth = 1.6;
  ctx.beginPath(); ctx.moveTo(top.r * 0.3, -3.6); ctx.lineTo(top.r * 0.3, 3.6); ctx.stroke();
  ctx.restore();
  // smile
  ctx.strokeStyle = '#33415c'; ctx.lineWidth = 2.4; ctx.lineCap = 'round';
  ctx.beginPath(); ctx.arc(top.x + lookX, top.y + top.r * 0.3 + lookY, top.r * 0.34,
                           0.2 * Math.PI, 0.8 * Math.PI); ctx.stroke();
  ctx.fillStyle = 'rgba(244,114,182,.45)';
  ctx.beginPath(); ctx.arc(top.x - top.r * 0.52, top.y + top.r * 0.28, top.r * 0.16, 0, TAU); ctx.fill();
  ctx.beginPath(); ctx.arc(top.x + top.r * 0.55, top.y + top.r * 0.28, top.r * 0.16, 0, TAU); ctx.fill();
  // hat: earmuffs (2-ball) vs top hat (3-ball)
  if (twoBall) {
    ctx.strokeStyle = '#a855f7'; ctx.lineWidth = 7;
    ctx.beginPath(); ctx.arc(top.x, top.y - top.r * 0.12, top.r * 0.96,
                             Math.PI * 1.08, Math.PI * 1.92); ctx.stroke();
    ctx.fillStyle = '#a855f7';
    for (const side of [-1, 1]) {
      ctx.beginPath(); ctx.arc(top.x + side * top.r * 0.94, top.y, top.r * 0.3, 0, TAU); ctx.fill();
      ctx.fillStyle = '#d8b4fe';
      ctx.beginPath(); ctx.arc(top.x + side * top.r * 0.94, top.y, top.r * 0.17, 0, TAU); ctx.fill();
      ctx.fillStyle = '#a855f7';
    }
  } else if (s.layers.length >= 3) {
    ctx.save(); ctx.translate(top.x, top.y - top.r * 0.78); ctx.rotate(-0.07);
    ctx.fillStyle = '#26324a';
    ctx.fillRect(-top.r * 0.52, -top.r * 1.05, top.r * 1.04, top.r * 1.05);
    ctx.beginPath(); ctx.ellipse(0, 0, top.r * 0.95, top.r * 0.2, 0, 0, TAU); ctx.fill();
    ctx.fillStyle = '#e63b2e'; ctx.fillRect(-top.r * 0.52, -top.r * 0.3, top.r * 1.04, top.r * 0.26);
    ctx.fillStyle = 'rgba(255,255,255,.92)';
    ctx.beginPath(); ctx.ellipse(0, -top.r * 1.06, top.r * 0.55, top.r * 0.13, 0, 0, TAU); ctx.fill();
    ctx.restore();
  }
  // snow load cap + warning wobble
  if (s.snowLoad > 0.06) {
    const wob = s.snowLoad > 0.72 ? Math.sin(state.time * 30) * 2.4 : 0;
    ctx.fillStyle = 'rgba(255,255,255,.95)';
    ctx.beginPath();
    ctx.ellipse(top.x + wob, top.y - top.r * 0.82, top.r * (0.4 + s.snowLoad * 0.55),
                5 + s.snowLoad * 13, 0, 0, TAU);
    ctx.fill();
    if (s.snowLoad > 0.72) {
      ctx.font = '700 19px Fredoka, sans-serif'; ctx.textAlign = 'center';
      ctx.fillText('⚠️', top.x, top.y - top.r - 30);
    }
  }
}
function drawPile(p) {
  const x = p.x - state.camX, gy = groundY(p.x);
  if (x < -220 || x > W + 220) return;
  drawShadow(p.x, gy + 2, p.w * 0.5, 0.16);
  const rnd = mulberry(p.seed);
  for (let i = 0; i < 5; i++) {
    const ox = (rnd() - 0.5) * p.w * 0.8, rr = p.h * (0.55 + rnd() * 0.6);
    snowBallFill(x + ox, gy - rr * 0.34, rr, p.seed + i * 31, 0, 0.5, true);
  }
  if (p.accessory === 'tophat') {
    ctx.save(); ctx.translate(x + p.w * 0.22, gy - p.h * 0.5); ctx.rotate(0.7);
    ctx.fillStyle = '#26324a'; ctx.fillRect(-17, -34, 34, 34);
    ctx.beginPath(); ctx.ellipse(0, 0, 30, 7, 0, 0, TAU); ctx.fill();
    ctx.fillStyle = '#e63b2e'; ctx.fillRect(-17, -10, 34, 8);
    ctx.restore();
  } else if (p.accessory === 'earmuff') {
    ctx.strokeStyle = '#a855f7'; ctx.lineWidth = 6;
    ctx.beginPath(); ctx.arc(x - p.w * 0.2, gy - p.h * 0.42, 24, Math.PI * 0.9, Math.PI * 1.9); ctx.stroke();
    ctx.fillStyle = '#a855f7';
    ctx.beginPath(); ctx.arc(x - p.w * 0.2 - 23, gy - p.h * 0.4, 10, 0, TAU); ctx.fill();
  }
  // half-buried carrot + scarf
  ctx.save(); ctx.translate(x - p.w * 0.3, gy - p.h * 0.34); ctx.rotate(2.6);
  ctx.fillStyle = '#f97316';
  ctx.beginPath(); ctx.moveTo(0, -5); ctx.lineTo(34, 0); ctx.lineTo(0, 5); ctx.closePath(); ctx.fill();
  ctx.restore();
  ctx.strokeStyle = '#e63b2e'; ctx.lineWidth = 8; ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(x + p.w * 0.05, gy - p.h * 0.55);
  ctx.quadraticCurveTo(x + p.w * 0.3, gy - p.h * 0.2, x + p.w * 0.44, gy - 4);
  ctx.stroke();
}

function render() {
  drawSky();
  drawMountains();
  drawForest();
  drawGround();
  drawFence();
  drawCabin(640);
  drawDecorTree(1010);
  drawLamp(1130);
  drawLamp(1980);
  drawPine(1620 - state.camX, groundY(1620) + 4, 1.9, phaseName() === 'night');
  drawPine(2320 - state.camX, groundY(2320) + 4, 2.2, phaseName() === 'night');

  for (const p of piles) drawPile(p);
  for (const s of snowmen) drawSnowman(s);

  // stack landing ring (cursor stack position, or Stack mode button)
  const stackPos = (state.mode !== 'menu' && player.carry) ? inStackPosition() : null;
  const modeTarget = (!stackPos && actionMode === 'stack') ? stackTarget() : null;
  if (state.mode !== 'menu' && player.carry &&
      (stackPos || (modeTarget && Math.abs(player.x - modeTarget.x) <= STACK_REACH))) {
    const t = stackPos || modeTarget;
    const rx = t.x - state.camX;
    let ry = groundY(t.x);
    if (t.kind === 'snowman') ry -= snowmanHeight(t.s);
    else if (t.kind === 'base') ry -= t.b.r * 1.55;
    const pulse = 1 + Math.sin(state.time * 6) * 0.1;
    ctx.strokeStyle = 'rgba(126,231,135,.95)'; ctx.lineWidth = 4;
    ctx.setLineDash([10, 8]);
    ctx.beginPath();
    ctx.ellipse(rx, ry - player.carry.r * 0.4, player.carry.r * pulse,
                player.carry.r * 0.42 * pulse, 0, 0, TAU);
    ctx.stroke(); ctx.setLineDash([]);
    // ghost of the ball where it will land
    ctx.fillStyle = 'rgba(255,255,255,.35)';
    ctx.beginPath();
    ctx.arc(rx, ry - player.carry.r * 0.55, player.carry.r * 0.92, 0, TAU);
    ctx.fill();
  }
  // throw aim line: clear dotted trajectory while press-hold aiming
  // (also in Throw mode), suppressed only in stack position
  if (state.mode !== 'menu' && player.carry && !stackPos &&
      (player.aiming || actionMode === 'throw')) {
    const { vx, vy, handX, handY } = throwVelocity();
    // black dotted line, clearly visible against the snow (thin white
    // halo keeps it readable against a dark sky); batched into 2 fills
    for (let pass = 0; pass < 2; pass++) {
      let px = handX, py = handY, pvx = vx, pvy = vy;
      ctx.fillStyle = pass === 0 ? 'rgba(255,255,255,.85)' : '#000000';
      ctx.beginPath();
      for (let i = 0; i < 42; i++) {
        const step = 0.045;
        pvy += 1500 * step; px += pvx * step; py += pvy * step;
        if (py > groundY(px)) break;
        if (i % 2 === 0) {
          const sx = px - state.camX;
          const r = pass === 0 ? 6.4 - i * 0.07 : 4.6 - i * 0.05;
          ctx.moveTo(sx + r, py);
          ctx.arc(sx, py, r, 0, TAU);
        }
      }
      ctx.fill();
    }
    // target ring at the cursor while aiming
    if (player.aiming) {
      const tx = pointer.worldX - state.camX;
      const ty = Math.min(pointer.y, groundY(pointer.worldX) - 6);
      const pulse = 1 + Math.sin(state.time * 10) * 0.15;
      ctx.strokeStyle = 'rgba(0,0,0,.95)'; ctx.lineWidth = 3.5;
      ctx.beginPath(); ctx.arc(tx, ty, 13 * pulse, 0, TAU); ctx.stroke();
      ctx.beginPath(); ctx.arc(tx, ty, 3, 0, TAU);
      ctx.fillStyle = '#000000'; ctx.fill();
    }
  }

  // characters behind held balls, then balls, then chunk particles
  for (const p of getRemote()) drawCharacter(p, false);
  for (const bot of bots) drawCharacter(bot, false);
  if (state.mode !== 'menu') drawCharacter(player, true);

  for (const b of balls) {
    const x = b.x - state.camX;
    if (x < -90 || x > W + 90) continue;
    if (b.state !== 'held') drawShadow(b.x, groundY(b.x) + 2, b.r * 0.9, 0.2);
    snowBallFill(x, b.y, b.r, b.seed, b.squash || 0);
  }
  for (const c of chunks) {
    const sx = c.x - state.camX;
    if (sx < -40 || sx > W + 40) continue;
    snowBallFill(sx, c.y, c.r, c.seed, 0, 0.9, true);
  }

  // falling snow (streaks in blizzard) — one batched path
  const wm = weatherMix();
  if (wm.wind > 0.55) {
    ctx.strokeStyle = 'rgba(255,255,255,.85)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    const dx = state.windGust * 26, dy = 13 + wm.snow * 8;
    for (const f of flakes) {
      const sx = f.x - state.camX;
      if (sx < -30 || sx > W + 30) continue;
      ctx.moveTo(sx, f.y);
      ctx.lineTo(sx - dx, f.y - dy);
    }
    ctx.stroke();
  } else {
    ctx.fillStyle = 'rgba(255,255,255,.92)';
    ctx.beginPath();
    for (const f of flakes) {
      const sx = f.x - state.camX;
      if (sx < -30 || sx > W + 30) continue;
      ctx.moveTo(sx + f.r, f.y);
      ctx.arc(sx, f.y, f.r, 0, TAU);
    }
    ctx.fill();
  }
  // fog (cached gradient, alpha via globalAlpha)
  if (wm.fog > 0.08) {
    if (!render.fogGrad || render.fogH !== Math.round(H)) {
      render.fogH = Math.round(H);
      render.fogGrad = ctx.createLinearGradient(0, H * 0.35, 0, H);
      render.fogGrad.addColorStop(0, 'rgba(225,235,245,0)');
      render.fogGrad.addColorStop(1, 'rgba(225,235,245,1)');
    }
    ctx.globalAlpha = wm.fog * 0.55;
    ctx.fillStyle = render.fogGrad; ctx.fillRect(0, 0, W, H);
    ctx.globalAlpha = 1;
  }
  // gentle vignette for eye comfort (cached gradient)
  const vKey = Math.round(W) + 'x' + Math.round(H);
  if (render.vigKey !== vKey) {
    render.vigKey = vKey;
    render.vigGrad = ctx.createRadialGradient(W / 2, H / 2, Math.min(W, H) * 0.42,
                                              W / 2, H / 2, Math.max(W, H) * 0.78);
    render.vigGrad.addColorStop(0, 'rgba(10,18,36,0)');
    render.vigGrad.addColorStop(1, 'rgba(10,18,36,.28)');
  }
  ctx.fillStyle = render.vigGrad; ctx.fillRect(0, 0, W, H);
  sceneryDirty = false;
}

/* ---------- UI wiring ---------- */
const $ = id => document.getElementById(id);
function showGame() {
  $('menuHome').classList.add('hidden');
  $('menuSetup').classList.add('hidden'); $('menuSetup').classList.remove('flex');
  $('hud').classList.remove('hidden');
  $('actionBar').classList.remove('hidden');
  setMode('throw'); updateActionBar(); updatePlayersChip();
}
function resetWorld() {
  balls = []; snowmen = []; piles = []; chunks = []; bots = [];
  remotePlayers = {}; remoteDirty = true; player.carry = null; player.rolling = null; player.action = null;
  snowDepth.fill(26); state.score = 0; state.combo = 0;
  $('scoreChip').textContent = '⭐ 0';
  // a starter base ball and one ambient snowman
  const b = newBall(1560, 0, 42); b.y = groundY(1560) - b.r * 0.82; balls.push(b);
  snowmen.push({ id: uid(), x: 2050, seed: 4242, snowLoad: 0.1, blink: 2, wave: 0,
    layers: [{ r: 46, seed: 111, off: 0 }, { r: 34, seed: 222, off: 3 }, { r: 24, seed: 333, off: -2 }] });
}
function startSolo() {
  if (ws) { ws.close(); ws = null; }
  state.mode = 'solo'; state.botLobby = false; roomKind = null;
  player.name = $('inpName').value.trim() || 'Snowy';
  resetWorld(); showGame();
  $('roomChip').classList.add('hidden');
  toast('❄️ Drag the ground snow to roll your first ball!');
}
async function startMulti(joinMsg) {
  $('setupError').textContent = 'Connecting…';
  player.name = $('inpName').value.trim() ||
    'Snowy' + Math.floor(rand(10, 99));
  player.avatar = { ...myAvatar };
  resetWorld();
  try {
    const joined = await connectMulti(joinMsg);
    state.mode = 'multi';
    showGame();
    if (joined.botLobby) {
      spawnBots();
      toast('🤖 Bot lobby — Mira, Rafi & Tuku are playing!');
    } else if (joined.roomKind === 'room') {
      toast('🏠 Room ' + joined.roomCode + ' — share the code with friends!');
    } else {
      toast('🌍 You joined a strangers valley!');
    }
    $('setupError').textContent = '';
  } catch (err) {
    $('setupError').textContent = '⚠️ ' + err.message;
    state.mode = 'menu';
  }
}
$('btnSolo').onclick = startSolo;
$('btnMulti').onclick = () => {
  $('menuHome').classList.add('hidden');
  $('menuSetup').classList.remove('hidden'); $('menuSetup').classList.add('flex');
  drawAvatarPreview();
};
$('btnBack').onclick = () => {
  $('menuSetup').classList.add('hidden'); $('menuSetup').classList.remove('flex');
  $('menuHome').classList.remove('hidden');
};
$('btnCreate').onclick = () => startMulti({ mode: 'room_create' });
$('btnJoin').onclick = () => {
  const code = $('inpCode').value.trim();
  if (!code) { $('setupError').textContent = 'Type a room code first.'; return; }
  startMulti({ mode: 'room_join', code });
};
$('btnStrangers').onclick = () => startMulti({ mode: 'strangers' });
$('btnMenu').onclick = () => {
  if (ws) { ws.close(); ws = null; }
  state.mode = 'menu'; bots = []; remotePlayers = {}; remoteDirty = true;
  $('hud').classList.add('hidden'); $('actionBar').classList.add('hidden');
  $('menuHome').classList.remove('hidden');
};
$('btnSound').onclick = () => {
  state.sound = !state.sound;
  $('btnSound').textContent = state.sound ? '🔊' : '🔇';
};
$('btnHelp').onclick = () => { $('menuHelp').classList.remove('hidden'); $('menuHelp').classList.add('flex'); };
$('btnHelpClose').onclick = () => { $('menuHelp').classList.add('hidden'); $('menuHelp').classList.remove('flex'); };
$('modeThrow').onclick = () => setMode('throw');
$('modeStack').onclick = () => setMode('stack');
$('btnAction').onclick = doAction;
$('btnDrop').onclick = doDrop;
$('btnPick').onclick = doPick;

/* avatar picker */
function buildPickers() {
  const cp = $('charPicker');
  for (const c of CHARACTERS) {
    const b = document.createElement('button');
    b.className = 'chip px-2.5 py-1.5 text-lg bg-slate-700 text-white';
    b.textContent = c.emoji; b.title = c.id;
    if (myAvatar.character === c.id) b.classList.add('sel');
    b.onclick = () => { myAvatar.character = c.id;
      cp.querySelectorAll('.chip').forEach(x => x.classList.remove('sel'));
      b.classList.add('sel'); drawAvatarPreview(); };
    cp.appendChild(b);
  }
  const hp = $('hatPicker');
  for (const h of HATS) {
    const b = document.createElement('button');
    b.className = 'chip px-2.5 py-1.5 text-lg bg-slate-700 text-white';
    b.textContent = h.emoji; b.title = h.id;
    if (myAvatar.hat === h.id) b.classList.add('sel');
    b.onclick = () => { myAvatar.hat = h.id;
      hp.querySelectorAll('.chip').forEach(x => x.classList.remove('sel'));
      b.classList.add('sel'); drawAvatarPreview(); };
    hp.appendChild(b);
  }
  for (const [elId, key] of [['scarfPicker', 'scarf'], ['coatPicker', 'coat']]) {
    const el = $(elId);
    for (const col of COLOURS) {
      const d = document.createElement('div');
      d.className = 'swatch' + (myAvatar[key] === col ? ' sel' : '');
      d.style.background = col;
      d.onclick = () => { myAvatar[key] = col;
        el.querySelectorAll('.swatch').forEach(x => x.classList.remove('sel'));
        d.classList.add('sel'); drawAvatarPreview(); };
      el.appendChild(d);
    }
  }
}
function drawAvatarPreview() {
  const c = $('avatarPreview'), pctx = c.getContext('2d');
  pctx.clearRect(0, 0, c.width, c.height);
  pctx.fillStyle = 'rgba(255,255,255,.92)';
  pctx.beginPath(); pctx.ellipse(60, 132, 52, 10, 0, 0, TAU); pctx.fill();
  previewDraw({ avatar: { ...myAvatar } }, pctx);
}
function previewDraw(fake, pctx) {
  // Swap the module-level ctx reference via a trick: temporarily replace
  // the canvas 2d context methods is complex; instead render character
  // shapes directly at preview scale using drawCharacter on main ctx is
  // not possible, so we draw a simplified preview here.
  const ch = charOf(fake.avatar), av = fake.avatar;
  pctx.save(); pctx.translate(60, 128); pctx.scale(0.92, 0.92);
  pctx.strokeStyle = '#33415c'; pctx.lineWidth = 11; pctx.lineCap = 'round';
  for (const s of [-1, 1]) {
    pctx.beginPath(); pctx.moveTo(0, -46); pctx.lineTo(s * 8, -4); pctx.stroke();
    pctx.fillStyle = '#26324a';
    pctx.beginPath(); pctx.ellipse(s * 8 + 5, -2, 10, 5.5, 0, 0, TAU); pctx.fill();
  }
  pctx.fillStyle = av.coat;
  pctx.beginPath();
  pctx.moveTo(-19, -38); pctx.quadraticCurveTo(-22, -78, -13, -88);
  pctx.lineTo(13, -88); pctx.quadraticCurveTo(22, -78, 19, -38);
  pctx.quadraticCurveTo(0, -30, -19, -38); pctx.closePath(); pctx.fill();
  pctx.strokeStyle = av.coat; pctx.lineWidth = 10;
  for (const [hx, hy] of [[10, -62], [19, -68]]) {
    pctx.beginPath(); pctx.moveTo(0, -76);
    pctx.quadraticCurveTo(hx * 0.55, -70, hx, hy); pctx.stroke();
    pctx.fillStyle = av.scarf;
    pctx.beginPath(); pctx.arc(hx, hy, 7.5, 0, TAU); pctx.fill();
  }
  // held ball
  const g = pctx.createRadialGradient(8, -84, 3, 17, -74, 26);
  g.addColorStop(0, '#fff'); g.addColorStop(1, '#c3d4e8');
  pctx.fillStyle = g;
  pctx.beginPath(); pctx.arc(17, -74, 19, 0, TAU); pctx.fill();
  pctx.fillStyle = av.scarf;
  pctx.beginPath(); pctx.ellipse(0, -86, 16, 7.5, 0, 0, TAU); pctx.fill();
  if (ch.ears === 'long') {
    pctx.fillStyle = ch.skin;
    for (const s of [-1, 1]) {
      pctx.beginPath(); pctx.ellipse(s * 9, -138, 6, 19, s * 0.18, 0, TAU); pctx.fill();
    }
  } else if (ch.ears) {
    pctx.fillStyle = ch.hair;
    for (const s of [-1, 1]) {
      pctx.beginPath();
      if (ch.ears === 'round') pctx.arc(s * 15, -123, 8, 0, TAU);
      else { pctx.moveTo(s * 7, -124); pctx.lineTo(s * 17, -142); pctx.lineTo(s * 20, -120); pctx.closePath(); }
      pctx.fill();
    }
  }
  pctx.fillStyle = ch.skin;
  pctx.beginPath(); pctx.arc(0, -108, 19, 0, TAU); pctx.fill();
  if (!ch.ears) {
    pctx.fillStyle = ch.hair;
    pctx.beginPath(); pctx.ellipse(0, -123, 19, 9, 0, Math.PI, TAU); pctx.fill();
  }
  if (ch.ears) {
    pctx.fillStyle = 'rgba(255,255,255,.75)';
    pctx.beginPath(); pctx.ellipse(6, -101, 10, 7, 0, 0, TAU); pctx.fill();
    pctx.fillStyle = '#26324a';
    pctx.beginPath(); pctx.ellipse(12, -104, 3.4, 2.6, 0, 0, TAU); pctx.fill();
  }
  pctx.fillStyle = '#26324a';
  for (const s of [-1, 1]) { pctx.beginPath(); pctx.arc(s * 7, -109, 2.6, 0, TAU); pctx.fill(); }
  pctx.strokeStyle = 'rgba(120,60,40,.8)'; pctx.lineWidth = 2;
  pctx.beginPath(); pctx.arc(3, -102, 6, 0.15 * Math.PI, 0.75 * Math.PI); pctx.stroke();
  if (av.hat === 'beanie') {
    pctx.fillStyle = av.scarf;
    pctx.beginPath(); pctx.arc(0, -115, 19.5, Math.PI, TAU); pctx.fill();
    pctx.fillRect(-19.5, -119, 39, 7);
    pctx.fillStyle = '#fff';
    pctx.beginPath(); pctx.arc(0, -135, 6.5, 0, TAU); pctx.fill();
  } else if (av.hat === 'tophat') {
    pctx.fillStyle = '#26324a'; pctx.fillRect(-12, -154, 24, 30);
    pctx.beginPath(); pctx.ellipse(0, -123, 24, 6, 0, 0, TAU); pctx.fill();
    pctx.fillStyle = av.scarf; pctx.fillRect(-12, -132, 24, 7);
  } else if (av.hat === 'earmuff') {
    pctx.strokeStyle = av.scarf; pctx.lineWidth = 5;
    pctx.beginPath(); pctx.arc(0, -111, 20, Math.PI * 1.05, Math.PI * 1.95); pctx.stroke();
    pctx.fillStyle = av.scarf;
    for (const s of [-1, 1]) { pctx.beginPath(); pctx.arc(s * 19, -108, 8, 0, TAU); pctx.fill(); }
  } else if (av.hat === 'santa') {
    pctx.fillStyle = '#e63b2e';
    pctx.beginPath();
    pctx.moveTo(-19, -116);
    pctx.quadraticCurveTo(-6, -150, 16, -142);
    pctx.quadraticCurveTo(26, -132, 18, -122);
    pctx.lineTo(19, -116); pctx.closePath(); pctx.fill();
    pctx.fillStyle = '#fff'; pctx.fillRect(-19, -121, 38, 8);
    pctx.beginPath(); pctx.arc(19, -121, 6.5, 0, TAU); pctx.fill();
  }
  pctx.restore();
}
buildPickers();
resetWorld();
state.mode = 'menu';

/* ---------- fullscreen (phone-friendly) ---------- */
async function toggleFullscreen() {
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
    } else if (document.documentElement.requestFullscreen) {
      await document.documentElement.requestFullscreen();
      // landscape lock where the browser allows it (Android Chrome etc.)
      if (screen.orientation && screen.orientation.lock) {
        try { await screen.orientation.lock('landscape'); } catch (e) { /* not allowed */ }
      }
    } else {
      toast('📱 Fullscreen not supported here — rotate to landscape, or Add to Home Screen');
    }
  } catch (e) {
    toast('📱 Fullscreen not available — rotate your phone to landscape');
  }
}
$('btnFullscreen').onclick = toggleFullscreen;
$('btnFullscreenHome').onclick = toggleFullscreen;

/* ---------- main loop ---------- */
let lastT = performance.now(), menuFrame = 0;
function frame(now) {
  const rawMs = now - lastT;
  const dt = Math.min(0.05, rawMs / 1000);
  lastT = now;
  // adaptive quality from real frame time (EMA + hysteresis)
  if (rawMs > 0 && rawMs < 250) {
    QUALITY.ema = QUALITY.ema * 0.95 + rawMs * 0.05;
    QUALITY.coolT -= dt;
    if (QUALITY.ema > 20 && QUALITY.level < 2 && QUALITY.coolT <= 0) {
      applyQuality(QUALITY.level + 1);
      QUALITY.coolT = 4; QUALITY.goodT = 0;
    } else if (QUALITY.ema < 11.5 && QUALITY.level > 0 && QUALITY.coolT <= 0) {
      QUALITY.goodT += dt;
      if (QUALITY.goodT > 5) {
        applyQuality(QUALITY.level - 1);
        QUALITY.coolT = 4; QUALITY.goodT = 0;
      }
    } else QUALITY.goodT = 0;
  }
  update(dt);
  // Portrait phones show the rotate prompt — skip rendering under it.
  // Menu backdrop renders at half rate; gameplay always full rate.
  const portraitPrompt = PORTRAIT && window.innerWidth <= 820;
  if (!portraitPrompt && (state.mode !== 'menu' || (menuFrame++ & 1) === 0)) render();
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
