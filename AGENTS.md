# Agent Instructions (`radio-stack`)

## Station Provisioning (`muega.cc`)
- For any request to add, remove, or modify a station or station badge (e.g. `NEW`) on `muega.cc`, strictly and autonomously follow [docs/ADD_STATION.md](docs/ADD_STATION.md) end-to-end (including verification, commits/pushes, live `homelab` deploy, and `curl` checks).
- Never violate strict CSP (`0` inline `<script>`/`<style>`, `0` `style=`/`innerHTML`, `0` external CDNs) and never modify `/etc/nixos/hosts/laptop/default.nix`.
