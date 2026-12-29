# `muega.cc` Station Provisioning Runbook (`ADD_STATION.md`)

Autonomous end-to-end procedure for **adding a station**, **changing/removing a station `badge` (e.g. `NEW`)**, or **removing a station** across `~/Projects/radio-stack` and `/etc/nixos`, including live deployment to `homelab`.

When the user asks to add, modify, or remove a station (or its badge), execute this entire runbook autonomously from start to finish without stopping for intermediate confirmations unless an unexpected error or safety boundary is hit.

---

## Minimal Inputs Required from the User

To **add a station**, the user only needs to provide:
1. **Name / `slug`** (e.g. `CHILLY` / `chilly` → mount `/listen/<slug>`, NAS dir `/mnt/nas-data/Giannis/Library/Audio/Radio/<slug>`).
2. **Description / Genre** (e.g. `Soft Pop`).
3. **Color / Theme direction** (e.g. petrol teal → derive a high-contrast dark terminal palette `{ accent, bg, menuBg, menuText }` with WCAG AAA contrast ≥ 7:1 on panels/buttons/dropdown and clear visual separation from all existing stations).
4. *(Optional)* **`badge`** (e.g. `"NEW"`) and/or **visualizer vibe note** (default: genre-appropriate mode, smooth blend, melodic/bass reactivity, 0 whiteouts).

To **add/change/remove a `badge`**, only the station `slug` and new `badge` (or removal) are needed.

---

## Operation A — Adding a New Station

### 1. `~/Projects/radio-stack` File Checklist

1. **`stations.example.json`**
   - Append the new station object (`slug`, `name`, `description`, `mount: "/listen/<slug>"`, optional `badge`, and `theme: { accent, bg, menuBg, menuText }`).
2. **`api/internal/metadata/filename.go`**
   - Add a `case "<slug>":` entry in `getStationDJProfile(slug)` with genre-appropriate `defaultCross`, `minCross`, `maxCross`, `fadeInRatio`, `fadeOutRatio`.
3. **`api/internal/mock/mock.go`**
   - Confirm `ServeMockAudioStream` harmonic modulo (`stationIdx%12` or larger) accommodates the new station count without colliding tones.
4. **`frontend/js/boot.js`**
   - Add `<slug>: { accent, bg, menuBg, menuText }` to `STATION_PALETTES` for zero-FOUC `?station=<slug>` / `?party=<slug>` boots.
5. **`frontend/js/preset-pools.js` + `flake.nix` (`.stamp`)**
   - Extract unused WASM-compatible presets from the pinned `butterchurn-presets` tarball (must satisfy `init_eqs_eel`, no `invert`/`solarize`/`brighten`, `gammaadj <= 2.05`, shader length `<= 4800`, built-in samplers only, not in `BLOCKED_PRESETS`, **0 overlaps** with any other station).
   - Empirically screen candidates in Headless Chromium with Butterchurn WASM (`onlyUseWASM: true`), rejecting any preset with console/WebGL/WASM errors, black output (`meanLuma < 0.045`), whiteouts (`maxLuma > 0.62` or `maxBrightFrac > 0.14`), strobes/flashes (`maxDelta > 0.06`), or slow frame times.
   - Add 32–35 exclusive verified presets under `STATION_PRESET_POOLS.<slug>` and update the header total comment.
   - Update the `.stamp` string in `flake.nix` (e.g. `butterchurn@3.0.0-beta.5+curated-<total>-v<N>`) so `devShell` refreshes `frontend/vendor/butterchurn-presets.min.js`.
6. **`frontend/js/visualizer.js`**
   - Add `STATION_VISUAL_PROFILES.<slug>` with curated `defaultMode` (`ascii` or `hybrid`), `hybridGlow`, `zenGlow`, `asciiFontSize`, `baseFlow`, `cycleMs`, `blendSec`, `charset`, `colorMix`, `secondaryRGB`, `analysisGain`, `analysisEQ`, `bandWeights`, `kickMix`, `kickSensitivity`, `beatFloor`, `attack`/`release`, tone curve (`contrast`, `blackFloor`, `gamma`, `highlightKnee`, `beatBoost`), and `presets: STATION_PRESET_POOLS.<slug>`.
7. **`frontend/index.html`**
   - Update station count in `<meta name="description">`, `og:description`, `twitter:description`, and selector comment.
   - Add `<a href="/listen/<slug>">NAME</a>` inside `<noscript>`.
   - Verify the `[ VISUALS ]` settings note accurately reflects preset counts and no hardcoded old station count remains.
8. **`frontend/manifest.json`**
   - Update station count in `"description"`.
9. **`frontend/sw.js`**
   - Bump `SHELL_CACHE` (e.g. `muega-shell-v4` → `muega-shell-v5`).
10. **`frontend/data/changelog.json`**
    - Prepend a new version entry summarizing the new station, palette, presets, and visual profile.

*(Verify `frontend/js/main.js` keyboard shortcuts cover the new station count — currently `1–9` bounded by `state.stations.length`.)*

### 2. `/etc/nixos` File Checklist

1. **`modules/homelab/services/radio.nix`** (Single Source of Truth)
   - Add the station entry to `defaultStations` (`slug`, `name`, `description`, `mount = "/listen/<slug>"`, optional `badge = "NEW"`, and `theme`).
   - Add `elsif slug == "<slug>" then <sec>` in `station_default_cross(slug)` matching `filename.go`.
   - Confirm automatic generation (already driven by `svcCfg.stations`):
     - `stationsJson` (emits `badge` only when non-null/non-empty via `lib.optionalAttrs`).
     - Icecast `<mount>` entry and `<sources>` limit (`lib.max 16 (builtins.length svcCfg.stations + 4)`).
     - Liquidsoap `mk_station(...)` call (`request.dynamic` → `amplify` → `cross` → `limit` → `mksafe` → MP3 192 kbps; safe even when NAS folder is empty).
     - `systemd.tmpfiles.rules` for `/mnt/nas-data/Giannis/Library/Audio/Radio/<slug>` (`0775 gkampisellis users -`).
     - Dynamic station count in `homelab.services.radio.description` and `systemd.services.liquidsoap.description`.
     - Dynamic Caddy mount allowlist in `modules/homelab/caddy.nix` (`radioMountPaths`).
2. **`flake.lock`**
   - After pushing `radio-stack`, run `nix flake update radio-stack` in `/etc/nixos`.

---

## Operation B — Adding, Changing, or Removing a Station `badge` (e.g. `NEW`)

No frontend or backend code changes are required (`badge` is fully config-driven):
1. Edit `/etc/nixos/modules/homelab/services/radio.nix`: set `badge = "NEW";` (or remove the `badge` line / set `badge = null;` to drop it).
2. *(Optional consistency)* Mirror the same `badge` change in `~/Projects/radio-stack/stations.example.json` (commit & push if changed).
3. In `/etc/nixos`: run `just fmt && just check && just lint && nix build .#nixosConfigurations.homelab.config.system.build.toplevel --no-link`.
4. Commit & push only the modified radio file(s), run the Full Auto Deploy step below, and verify via `curl -fsS https://muega.cc/api/state`.

---

## Operation C — Removing a Station

1. Remove the station from `defaultStations` and `station_default_cross` in `/etc/nixos/modules/homelab/services/radio.nix`.
2. In `~/Projects/radio-stack`: remove from `stations.example.json`, `api/internal/metadata/filename.go`, `frontend/js/boot.js`, `frontend/js/preset-pools.js`, `frontend/js/visualizer.js`, `<noscript>` and station-count texts in `frontend/index.html` & `frontend/manifest.json`; bump `.stamp` in `flake.nix` and `SHELL_CACHE` in `frontend/sw.js`; add an entry in `frontend/data/changelog.json`.
3. **Never delete NAS audio files** under `/mnt/nas-data/Giannis/Library/Audio/Radio/<slug>` unless the user explicitly instructs you to remove them.
4. Run all verification guardrails, commit & push both repos, deploy to `homelab`, and confirm `/api/state`, `/streams.m3u`, `/streams.json`, and `/listen/<slug>` (`404`).

---

## Permanent Guardrails (Must Pass Before Commit/Deploy)

- **Strict CSP (zero exceptions):**
  - `0` inline `<script>`, `0` `<style>`, `0` `style=` attributes, `0` `setAttribute('style', ...)`, `0` `innerHTML`, `0` external CDNs, `0` CSP violations.
  - Static check:
    ```bash
    ! grep -rn --exclude-dir=vendor -E "style=|setAttribute\(['\"]style|innerHTML|<style|<script[^>]*>[^<]|https?://(cdn|unpkg|jsdelivr|fonts\.googleapis)" frontend/ | grep -v "zero inline style="
    ```
- **Go Backend (`CGO_ENABLED=0`):**
  ```bash
  cd ~/Projects/radio-stack
  nix develop --command go test -C api ./...
  nix build .#radio-api --no-link
  nix build .#radio-frontend --no-link
  ```
- **Headless Chromium E2E Verification (Desktop `1280×800` & Mobile `390×844`):**
  - Run the built `radio-api --mock-mode` serving the built `radio-frontend` with `stations.example.json`.
  - Verify `/api/state` station count, new station fields/badge, `/streams.m3u`, `/streams.json`.
  - Verify Desktop (`1280×800`) and Mobile (`390×844`): theme CSS vars, badge visibility in `#current-channel`, dropdown, and `[ STATIONS ]` tab with **0 overflow / 0 overlap / single-line header**.
  - Cycle through **every single preset** of the new station live in Butterchurn WASM with **0 console errors, 0 JS exceptions, 0 CSP violations**.
- **Liquidsoap Script Check:**
  - Verify the built `radio.liq` passes strict validation:
    ```bash
    TMPDIR=$(mktemp -d)
    HOME="$TMPDIR" XDG_CACHE_HOME="$TMPDIR" liquidsoap --no-cache --check --strict "$LIQ_PATH"
    rm -rf "$TMPDIR"
    ```
  - *(Also executed automatically inside the `radio.liq` derivation during the `homelab` build.)*
- **NixOS Formatting, Lint & Build:**
  ```bash
  cd /etc/nixos
  nix flake update radio-stack
  just fmt && just check && just lint
  nix build .#nixosConfigurations.homelab.config.system.build.toplevel --no-link
  ```
- **Hard Boundaries:**
  - **NEVER** modify `/etc/nixos/hosts/laptop/default.nix`.
  - **NEVER** run `nixos-rebuild switch` locally on the laptop; deploy strictly over SSH on `homelab`.
  - **NEVER** stage or commit unrelated modified files in `/etc/nixos` (always stage explicit paths).

---

## Full Auto Deploy & Live Verification

After all checks pass, execute end-to-end automatically:

1. **Commit & Push `radio-stack`:**
   ```bash
   cd ~/Projects/radio-stack
   git add -A
   git commit -m "feat: add station <NAME> (<Genre>) & verified Butterchurn presets"
   git push origin main
   ```
2. **Update Lock, Verify, Commit & Push `/etc/nixos`:**
   ```bash
   cd /etc/nixos
   nix flake update radio-stack
   just fmt && just check && just lint
   nix build .#nixosConfigurations.homelab.config.system.build.toplevel --no-link
   git add modules/homelab/services/radio.nix flake.lock
   git commit -m "feat(radio): add station <NAME> (<Genre>) & bump radio-stack"
   git push origin main
   ```
3. **Deploy Live on `homelab`:**
   ```bash
   ssh homelab 'cd /etc/nixos && git pull --ff-only origin main && sudo nixos-rebuild switch --flake .#homelab'
   ```
4. **Live Service & NAS Directory Verification on `homelab`:**
   ```bash
   ssh homelab '
     systemctl is-active icecast liquidsoap radio-api caddy &&
     test -z "$(systemctl --failed --no-legend)" &&
     stat -c "%a %U %G %n" /mnt/nas-data/Giannis/Library/Audio/Radio/<slug>
   '
   ```
   Confirm all 4 units are `active`, `0` failed units, and NAS folder permissions are `775 gkampisellis users`.
5. **Live Public Endpoint Verification (`https://muega.cc`):**
   ```bash
   curl -fsS https://muega.cc/api/state | jq '{count: (.stations | length), station: (.stations[] | select(.slug=="<slug>"))}'
   curl -fsS https://muega.cc/streams.m3u | grep -C1 "<slug>"
   curl -fsS https://muega.cc/streams.json | jq '.streams[] | select(.slug=="<slug>")'
   curl -sS -D - --max-time 3 -o /dev/null https://muega.cc/listen/<slug>
   ```
   Confirm `HTTP 200` and `content-type: audio/mpeg` on `/listen/<slug>`.
6. **Final Report to the User:**
   - Return only a concise confirmation summary (commits, live verification status) plus the exact NAS path `/mnt/nas-data/Giannis/Library/Audio/Radio/<slug>` ready for uploading music.
