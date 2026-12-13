# VaderGlow

**▶ [Open the live app](https://mok73125.github.io/VaderGlow/web/)** — no install, works right now.

Control the lighting on a **Flydigi CD2 charging dock** from your browser.
No install, no driver, no account — open the page, pick the dock, done.

VaderGlow is an independent web rewrite inspired by [FlyGlow](https://github.com/PsinaDev/FlyGlow)
by PsinaDev. It is not affiliated with, endorsed by, or connected to Flydigi.

## Features

- **Zero install** — a static web app; nothing to download or run locally.
- **WebHID transport** — talks to the dock directly from Chromium-based browsers.
- **Fake dock mode** — a built-in simulation (ported from
  [OpenFlydigi](https://github.com/mkaliaha/openflydigi)) so you can try the
  whole flow without hardware.
- **Reference patterns** — the gamma ramp and curve test that FlyGlow uses for
  hardware bring-up, reproducible to the byte.
- **`.flyglow` preset import** — load existing presets and send them to the dock.
- **Hex monitor** — every byte sent and received, with click-to-copy, for
  debugging and protocol verification.
- **Live state panel** — polls the dock's stored config (cmd 20) while
  connected, estimates the playback position from your last upload, and flags
  it "content changed" if the dock ever reports something else. The dock is
  fire-and-forget by firmware design, so this is the closest honest readout of
  "what is showing right now".

## Run it locally

The page needs a secure context for WebHID; `localhost` counts.

```bat
serve.bat
```

This starts a tiny zero-dependency Node static server (`serve.mjs`) on
<http://localhost:8080>. If you prefer Python and have it installed,
`python -m http.server 8080` from the `web/` directory works just as well.

Then open <http://localhost:8080>. Pick **Fake dock (simulation)** to explore
without hardware, or **Real dock (WebHID)** and press *Connect* to choose your
CD2 when the browser prompts.

## Deploy to GitHub Pages

1. Push this repository to GitHub (a public repo is required for free Pages).
2. In **Settings → Pages**, set the source to the `main` branch.

The site is then live at `https://<your-username>.github.io/VaderGlow/web/` —
all asset paths are relative, so the `web/` subdirectory works as-is. (If you
ever want it at the bare repository URL instead, move the contents of `web/`
to the repo root; nothing else needs to change.)

## Testing against a real dock

The bench page is the hardware validation rig. Every required item has now
been settled on a real CD2; only an optional experiment remains.

Settled on a CD2 (firmware 0.0.3.9):

- **Framing** — variant **B** (bare `5A A5 …`, no leading report-id byte) is
  correct: every heartbeat drew a reply in ~5 ms, 100% of the time. Variant
  A's leading `00` made the dock ignore every write. B is now the default;
  the select still offers A for other docks/stacks.
- **Input leading byte** — the dock's input reports start straight at the
  `5A A5` magic; there is no leading `00` to strip.
- **Info queries** — heartbeat (firmware), UID and nickname (unset) all
  answer; the hex monitor and the dock-info panel show the results.
- **No concurrent commands** — three queries sent in the same millisecond got
  two replies; the third (UID) was silently dropped at the dock's HID layer.
  Sent standalone, the UID query answers in ~9 ms. All writes now go through
  one serialized chain in `hid.js`, matching charger.py's `dock.claim()`.
- **Upload path, end to end** — a gamma-ramp upload (10 packs, 492-byte blob)
  completed against the live dock:
  - cmd 97 start payload `0A 00 00 00 0A` = charger.py's `(10, 0, 0, total_hi,
    total_lo)` with the true pack count; the dock acked (`5A A5 61 02 00 63`)
    in 9 ms.
  - every pack header `00 0A 00 <idx_be16> <len>` matched charger.py's layout;
    the final pack carried 42 bytes (true `ceil(len/50)`, not Flydigi's `+1`
    quirk); all 10 packs acked in ~3 ms each, no retries. Each pack ack echoes
    total+index back (`5A A5 62 07 00 0A 00 <idx> 00 …`).
  - the heartbeat timer pauses for the transfer and resumes cleanly afterwards.
  - post-upload read-back (cmd 20) returned `03 64 C8 00 00` — mode 3,
    brightness 100, period 200, direction 0, no colours — exactly the uploaded
    config; blob size 492 = 6-byte header + 486 frame bytes (162 × 3).
- **Auto-play** — after the upload the dock showed the config on its own, with
  no further commands, held exactly as the page previewed. The reference
  patterns are one static frame by design (mode 3, a single 162-LED palette),
  so a static hold matching the preview is the correct result.
- **Multi-frame animation** — the "Cycle test" pattern (4 frames, 400 ms per
  frame, a dot sweeping LEDs 20 → 60 → 101 → 141) was uploaded (39 packs) and
  the dock animated the sweep on its own, cycling continuously. The read-back
  reported mode 3, period 20, brightness 100%.
- **Interrupted upload** — a synthetic `disconnect` event fired mid-transfer
  of the 128-frame stress pattern (1,245 packs): the upload aborted cleanly
  at ~20% with "The dock disconnected." in both status fields — zero hangs,
  UI reset correctly. A page reload re-attached without a user gesture and a
  follow-up upload succeeded. (The synthetic event drives the same teardown
  path a physical unplug runs on our side; only Chrome's own OS-event
  plumbing is left untested by automation.)
- **Gamma ramp** — the dock's output matches FlyGlow's on the same hardware.
  The dock's LEDs run slightly cool/blue; that is a property of the LED
  hardware, not of the gamma bake.
- **Cmd 25 — charging animation ("power display")** — `cd2_show_animation_when_charging`
  is a persistent enable-byte setting, verified on a real Vader 5 Pro dock:
  writes are ACKed (`5A A5 19 03 00 1C`) and read back from the heartbeat at
  `data[17]` (frame index 21). It is a genuine trigger, not inert storage —
  with the setting **off**, a docked, charging pad loops the uploaded light
  show; with it **on**, the docking (charging) event instead plays Flydigi's
  built-in charging animation, a blue→purple battery-level gradient on the
  triangle matrix, *replacing* the uploaded show. The trigger is the charging
  event, so undock → redock is needed after toggling. Fully reversible. In the
  app this belongs in the settings panel as a "show charging animation while
  docked" preference that overrides uploaded scenes during charging.

- **Cmds 22 / 23 — single-frame live write** — the editor's live-preview path,
  verified end to end on the real dock (bench "Live frame probe" button,
  `writeRgbFrame`):
  - the start packet is the SDK's exact shape, sent **unpadded**:
    `5A A5 16 06 00 00 00 0A 26` (`0A` = 10 packs), acked `5A A5 16 03 00 …`;
  - all 10 cmd 23 packs acked in ~3–4 ms each, no retries — pack order and LED
    indexing proven visually: the dock held a smooth red→green→blue gradient
    across all 162 LEDs, no colour jumps or clipping;
  - the write is display-only: the cmd 20 read-back afterwards still returns
    the stored config untouched, and heartbeats/polling resume cleanly.
  The firmware honors it, so the Phase 2 editor can use it for instant
  single-frame previews exactly the way Space Station's editor does.

## Running the tests

```sh
node --test
```

The suite covers the protocol framing, reply parsers, the fake dock, the
preview geometry, the upload state machine (including the pack-count trap and
timeout aborts), and the live-state panel (blob→read-back transposition, the
config-match invalidation, and the playback-position estimate).

## Credits and license

- Inspired by [FlyGlow](https://github.com/PsinaDev/FlyGlow) by PsinaDev
  (MIT). Independent web rewrite — not affiliated with Flydigi.
- Protocol knowledge and the fake-dock simulation derive from
  [OpenFlydigi](https://github.com/mkaliaha/openflydigi) (CC0).
- This project is licensed under the [MIT License](LICENSE).

