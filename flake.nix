{
  description = "Self-hosted multi-station web radio companion API and frontend";

  inputs = {
    nixpkgs.url = "github:nixos/nixpkgs/nixos-26.05";
  };

  outputs =
    { self, nixpkgs }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
      ];
      forAllSystems =
        f:
        nixpkgs.lib.genAttrs systems (
          system:
          f {
            inherit system;
            pkgs = nixpkgs.legacyPackages.${system};
          }
        );
    in
    {
      packages = forAllSystems (
        { pkgs, ... }:
        let
          radio-api = pkgs.buildGoModule {
            pname = "radio-api";
            version = "0.1.0";
            src = ./api;

            vendorHash = "sha256-h49chNxOMzKUKN26Hf51eZjtfu7zIY0PRhI5w8XhDrQ=";

            env.CGO_ENABLED = 0;

            ldflags = [
              "-s"
              "-w"
            ];

            nativeCheckInputs = [ pkgs.ffmpeg-headless ];

            meta = with pkgs.lib; {
              description = "Companion HTTP/SSE API and deck manager for multi-station web radio";
              mainProgram = "radio-api";
              platforms = platforms.linux;
            };
          };
          butterchurnSrc = pkgs.fetchurl {
            url = "https://registry.npmjs.org/butterchurn/-/butterchurn-3.0.0-beta.5.tgz";
            hash = "sha512-BStK4OAbBb9Pvt8PuQlS4WVmYBwU1KuDMRHF1V89QjoIFauAqq7tpV4EpYXj7K563r5daLrMX+2y5DBhZZ9Xig==";
          };

          butterchurnPresetsSrc = pkgs.fetchurl {
            url = "https://registry.npmjs.org/butterchurn-presets/-/butterchurn-presets-3.0.0-beta.4.tgz";
            hash = "sha512-TbQLUPvGOYMZAtWKoCmBtludh9aQZ6NaMGQU4lvPeadBPy3Du3yNmwBjlTMLP5c5mRWElxQPjTL1PtR7FZK3OQ==";
          };

          butterchurn-vendor = pkgs.stdenvNoCC.mkDerivation {
            pname = "butterchurn-vendor";
            version = "3.0.0-beta.5";

            dontUnpack = true;
            dontBuild = true;

            nativeBuildInputs = [ pkgs.nodejs-slim ];

            installPhase = ''
              runHook preInstall
              mkdir -p "$out" tmp/bc tmp/presets
              tar -xzf "${butterchurnSrc}" -C tmp/bc
              tar -xzf "${butterchurnPresetsSrc}" -C tmp/presets

              # Static ESM build with embedded WASM (strip missing sourceMappingURL comment)
              sed '/^\/\/# sourceMappingURL=/d' tmp/bc/package/dist/butterchurn.min.js > "$out/butterchurn.min.js"
              sed '/^\/\/# sourceMappingURL=/d' tmp/bc/package/dist/isSupported.min.js > "$out/isSupported.min.js"

              # Build deterministic custom curated preset pack (only the exclusive station presets from base/extra/md1/nonMinimal)
              node --input-type=module - "${./frontend/js/preset-pools.js}" "tmp/presets/package/dist" "$out/butterchurn-presets.min.js" <<'EOF'
              import { readFileSync, writeFileSync } from "node:fs";
              import { join } from "node:path";
              import { pathToFileURL } from "node:url";
              import vm from "node:vm";

              const [poolsPath, distDir, outPath] = process.argv.slice(2);
              const { STATION_PRESET_POOLS } = await import(pathToFileURL(poolsPath).href);

              const packs = ["base", "extra", "md1", "nonMinimal"];
              const allPresets = new Map();
              for (const pack of packs) {
                const code = readFileSync(join(distDir, pack + ".min.js"), "utf8");
                const mod = { exports: {} };
                const ctx = vm.createContext({ module: mod, exports: mod.exports, self: {}, window: {} });
                vm.runInContext(code, ctx);
                const obj = (mod.exports && mod.exports.default) || mod.exports || {};
                for (const [k, v] of Object.entries(obj)) {
                  if (!allPresets.has(k)) allPresets.set(k, v);
                }
              }

              const seen = new Map();
              const orderedNames = [];
              for (const [slug, names] of Object.entries(STATION_PRESET_POOLS)) {
                for (const name of names) {
                  if (seen.has(name)) {
                    throw new Error("Duplicate preset across stations: " + name + " (" + seen.get(name) + " & " + slug + ")");
                  }
                  const preset = allPresets.get(name);
                  if (!preset) {
                    throw new Error("Curated preset not found in pinned tarball: " + name + " (" + slug + ")");
                  }
                  const b = preset.baseVals || {};
                  if (!Object.prototype.hasOwnProperty.call(preset, "init_eqs_eel")) {
                    throw new Error("Preset is not WASM-compatible (missing init_eqs_eel): " + name);
                  }
                  if (Number(b.invert || 0) >= 1 || Number(b.solarize || 0) >= 1 || Number(b.brighten || 0) >= 1 || Number(b.gammaadj ?? 1) > 2.05) {
                    throw new Error("Preset failed whiteout safety check: " + name);
                  }
                  const shaderLen = (preset.warp ? preset.warp.length : 0) + (preset.comp ? preset.comp.length : 0);
                  if (shaderLen > 4800) {
                    throw new Error("Preset exceeded 4800-char shader limit (" + shaderLen + "): " + name);
                  }
                  seen.set(name, slug);
                  orderedNames.push(name);
                }
              }

              orderedNames.sort();
              const curated = {};
              for (const name of orderedNames) {
                curated[name] = allPresets.get(name);
              }

              const jsonPayload = JSON.stringify(curated);
              const bundle = [
                "/* butterchurn-presets@3.0.0-beta.4 (curated exclusive station pack — " + orderedNames.length + " presets, WASM EEL) */",
                "const __bcMod = { exports: {} };",
                "(function (root, factory) {",
                "  if (typeof module === 'object' && module.exports) module.exports = factory();",
                "  else root.butterchurnPresets = factory();",
                "})(typeof self !== 'undefined' ? self : globalThis, function () {",
                "  return " + jsonPayload + ";",
                "});",
                "const __bcPresets = (typeof self !== 'undefined' && self.butterchurnPresets) || globalThis.butterchurnPresets || __bcMod.exports || {};",
                "export function getPresets() { return __bcPresets; }",
                "export default { getPresets };",
                "",
              ].join("\n");

              writeFileSync(outPath, bundle, "utf8");
              EOF

              printf '%s\n' 'butterchurn@3.0.0-beta.5+curated-120-v1' > "$out/.stamp"
              runHook postInstall
            '';

            meta = with pkgs.lib; {
              description = "Pinned Butterchurn WASM ESM bundle and curated exclusive preset pack";
              license = licenses.mit;
              platforms = platforms.all;
            };
          };

          radio-frontend = pkgs.stdenvNoCC.mkDerivation {
            pname = "radio-frontend";
            version = "0.4.0";
            src = ./frontend;

            dontBuild = true;

            installPhase = ''
              runHook preInstall
              mkdir -p "$out"
              cp -r . "$out/"
              rm -rf "$out/vendor"
              mkdir -p "$out/vendor"
              cp -r "${butterchurn-vendor}/." "$out/vendor/"
              rm -f "$out/vendor/.stamp"
              runHook postInstall
            '';

            meta = with pkgs.lib; {
              description = "Static vanilla HTML5/CSS/JS frontend for multi-station web radio";
              platforms = platforms.all;
            };
          };
        in
        {
          inherit radio-api radio-frontend butterchurn-vendor;
          default = radio-api;
        }
      );

      devShells = forAllSystems (
        { pkgs, ... }:
        let
          vendorPkg = self.packages.${pkgs.stdenv.hostPlatform.system}.butterchurn-vendor;
        in
        {
          default = pkgs.mkShell {
            packages = with pkgs; [
              go
              ffmpeg-headless
              sqlite
              nixfmt
            ];
            shellHook = ''
              if [ -d frontend ] && ! cmp -s "${vendorPkg}/.stamp" frontend/vendor/.stamp 2>/dev/null; then
                mkdir -p frontend/vendor
                cp -f "${vendorPkg}/butterchurn.min.js" frontend/vendor/butterchurn.min.js
                cp -f "${vendorPkg}/isSupported.min.js" frontend/vendor/isSupported.min.js
                cp -f "${vendorPkg}/butterchurn-presets.min.js" frontend/vendor/butterchurn-presets.min.js
                cp -f "${vendorPkg}/.stamp" frontend/vendor/.stamp
                chmod 0644 frontend/vendor/* frontend/vendor/.stamp
              fi
            '';
          };
        }
      );

      formatter = forAllSystems ({ pkgs, ... }: pkgs.nixfmt);
    };
}
