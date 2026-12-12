# Doodle District

A first-person survival shooter drawn in blue ballpoint on lined notebook paper. Grapple across
rooftops and canyons, slice bullets back at the doodles that fired them, lob grenades, and see how
many waves you can survive. Play alone, survive with friends, or fight them.

Everything you see is generated in code with three.js. There are no models, textures or sound
files: the paper, the ink outlines, the hatching, the enemies and the music are all procedural, including the 8-bit themes, one per map (toggle them in settings or with M).

## Running it

It is a static site, so any web server works. Locally:

```bash
python3 serve.py 8910
```

then open http://127.0.0.1:8910. On Vercel (or any static host) just deploy the folder as is.

For big online lobbies (up to 50 players) also run the relay server, which needs only Node 18+:

```bash
node server/relay.js        # listens on 127.0.0.1:8920; a page on localhost finds it there
```

`docker compose up --build` runs both: nginx serves the site on 127.0.0.1:8901 and proxies `/relay`
to the relay in the same container. Relay settings come from the environment: `RELAY_PORT`,
`RELAY_HOST`, `RELAY_MAX_PLAYERS` (50), `RELAY_MAX_ROOMS` (200), `RELAY_MAX_CLIENTS` (2000).
`GET /relay/health` reports rooms and players.

## Modes

- **Solo**: survive the waves. Bosses every fifth wave, checkpoints unlock at wave 5, 10, 15...
- **Free for all**: up to 50 players with the relay server (ten peer-to-peer), first to 20 kills, with a ten minute cap shown on screen that starts once a second player is in. Anyone in the lobby can start. After the death cam a press of any button brings you back with a two second shield; two and a half minutes without input gets you kicked, with a one-click rejoin. Health
  regenerates after a few seconds out of combat (not while sprinting), so only ammo drops in.

When the relay server answers (`/relay` on the same host, or port 8920 on a local dev page), online
play goes through it: every player keeps one WebSocket, and the relay batches and fans messages out,
so the host's upload no longer grows with the lobby. The host's browser is still the referee, and if
the host leaves the relay hands the job to the longest-present player without anyone reconnecting.
Local pages use a separate `dev` namespace on the relay, so testing never shows up in live lobbies.

Without the relay, multiplayer falls back to peer-to-peer over WebRTC (PeerJS), so it still works
from a static host with no game server, for up to ten players. Under PLAY ONLINE you can Quick Play (joins an open public lobby, or opens one for you),
create a public or private lobby, or join a friend's lobby with their five letter code. People can
join a match already in progress. The host's browser keeps score; each player runs their own body.

## Controls

| Action | Mouse + keyboard | PS5 controller |
| --- | --- | --- |
| Move / look / sprint | WASD, mouse, Shift | L stick, R stick, L3 |
| Fire / slash | LMB | R2 |
| Aim / block (katana) | RMB | L2 |
| Jump, wall jump, double jump | Space | ✕ |
| Slide, air dash | C / Ctrl (X, Alt) | ○ |
| Grapple (hold to reel) | Q / E | L1 |
| Quick katana slash | F | R1 |
| Reload | R | □ |
| Grenade (hold to throw further) | G | R3 or d-pad up |
| Katana dash (gauge lit) | both mouse buttons or X | L2 + R2 |
| Weapons | 1-4 / wheel | △, d-pad |
| Scoreboard (online) | Tab | Create |
| Menu | Esc | Options |

On-screen hints follow whichever device you touched last.

## Weapons and gear

Rifle, shotgun, sniper (with scope) and a katana. Holding block with the katana parries
some incoming bullets and returns a share of them. Katana kills charge a gauge; when it is lit you
can dash to a marked enemy and execute it (solo only). Grenades bounce, then go off in a thick orange blast that scorches the paper; holding the
button winds up a longer throw and shows the arc. The grapple runs on breath: hanging drains it,
landing refills it, and a slash through someone's rope cuts it. Against other players a raised katana parries
slashes and turns some bullets aside, and the guns use their own damage table; the sniper still erases in one shot.

## Maps

- **Doodle District**: streets, rooftops and fire escapes, with grapple rings on the high spots. Solo
  plays the tight original block. A match opens it up: a ring of empty street, walls, a ribbed dome
  that cannot be hooked, an open field in the middle crossed by a ruler bridge, a few pads hung from
  the dome, and slow paper planes you can hook and ride (the solo planes too).
- **Doodle Mexico**: a sun-baked pueblo. A plaza with a fountain and a giant sombrero floating over it,
  a bandstand where three mariachis never stop playing, a church with a bell tower you can climb and
  a domed second tower, adobe houses with roof stairs, papel picado strung across the square, a
  market of striped stalls and hanging piñatas, a taco cart, cacti and mesas all around. Pots, crates,
  barrels, cacti and piñatas all break under bullets, blades and blasts; piñatas drop tacos, which are
  the health pickups here. The map plays its own mariachi waltz.

Pick the map on the main menu for solo; the host picks it in the lobby for a match, and everyone
starts in a different spot.

## Enemies

Grunts, rushers, bombers, snipers with dodgeable lasers, flyers, heavies and shield bearers. Bosses
rotate: The Doodler, The Eraser and The Inkblot, each with its own moves.

## How the look works

The scene renders to a buffer holding shade, an ink id and view-space normals plus a float depth.
A post pass draws outlines from an inverse-depth Laplacian, adds surface-following hatching, paper
grain, ruled lines and the red margin. Wobble is static so nothing flickers.
