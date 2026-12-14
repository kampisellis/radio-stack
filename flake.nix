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

              # Static ESM build with embedded WASM:
              # - strip missing sourceMappingURL comment
              # - use standard detached <canvas> instead of OffscreenCanvas (prevents WebGL2 null crash on mobile Safari/WebViews & enables reliable webglcontextlost recovery)
              # - reduce WASM linear memory from 128 MB/preset to 64 KB (non-megabuf) / 2 MB (megabuf) to prevent mobile/desktop WASM OOM
              node --input-type=module - "tmp/bc/package/dist/butterchurn.min.js" "$out/butterchurn.min.js" <<'EOF'
              import { readFileSync, writeFileSync } from "node:fs";

              const [inPath, outPath] = process.argv.slice(2);
              let code = readFileSync(inPath, "utf8").replace(/^\/\/# sourceMappingURL=.*$/gm, "");

              const patches = [
                [
                  "t.MAX_LOOP_COUNT=1048576,t.BUFFER_SIZE=8388608,t.WASM_MEMORY_SIZE=Math.ceil(8*t.BUFFER_SIZE*2/65536)",
                  "t.MAX_LOOP_COUNT=1048576,t.BUFFER_SIZE=131072,t.WASM_MEMORY_SIZE=Math.ceil(8*t.BUFFER_SIZE*2/65536)",
                ],
                [
                  "T=[[1,...r.unsignedLEB128(A.WASM_MEMORY_SIZE),...r.unsignedLEB128(A.WASM_MEMORY_SIZE)]]",
                  "T=[[1,...r.unsignedLEB128(u.includes(\"_getBufferIndex\")?A.WASM_MEMORY_SIZE:1),...r.unsignedLEB128(u.includes(\"_getBufferIndex\")?A.WASM_MEMORY_SIZE:1)]]",
                ],
                [
                  "window.OffscreenCanvas?this.internalCanvas=new OffscreenCanvas(s,r):(this.internalCanvas=document.createElement(\"canvas\"),this.internalCanvas.width=s,this.internalCanvas.height=r)",
                  "(this.internalCanvas=document.createElement(\"canvas\"),this.internalCanvas.width=s,this.internalCanvas.height=r)",
                ],
              ];

              for (const [find, replace] of patches) {
                if (!code.includes(find)) {
                  throw new Error("Expected Butterchurn patch anchor not found: " + find);
                }
                code = code.replace(find, replace);
              }

              writeFileSync(outPath, code, "utf8");
              EOF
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

              const BUILTIN_SAMPLERS = new Set([
                "sampler_main", "sampler_fw_main", "sampler_fc_main", "sampler_pw_main", "sampler_pc_main",
                "sampler_blur1", "sampler_blur2", "sampler_blur3",
                "sampler_noise_lq", "sampler_noise_lq_lite", "sampler_noise_mq", "sampler_noise_hq",
                "sampler_pw_noise_lq", "sampler_noisevol_lq", "sampler_noisevol_hq",
                "sampler_fw_noise_lq", "sampler_fc_noise_lq", "sampler_pc_noise_lq",
                "sampler_fw_noise_mq", "sampler_fc_noise_mq", "sampler_pw_noise_mq", "sampler_pc_noise_mq",
                "sampler_fw_noise_hq", "sampler_fc_noise_hq", "sampler_pw_noise_hq", "sampler_pc_noise_hq",
                "sampler_pw_noise_lq_lite", "sampler_fw_noise_lq_lite", "sampler_fc_noise_lq_lite", "sampler_pc_noise_lq_lite",
                "sampler_pw_noisevol_lq", "sampler_fw_noisevol_lq", "sampler_fc_noisevol_lq", "sampler_pc_noisevol_lq",
                "sampler_pw_noisevol_hq", "sampler_fw_noisevol_hq", "sampler_fc_noisevol_hq", "sampler_pc_noisevol_hq",
              ]);
              const BLOCKED_PRESETS = new Set([
                "Flexi + Martin - astral projection",
                "Rovastar & Loadus + Zylot - FractalDrop (Spark Machine v2.0)",
              ]);

              const seen = new Map();
              const orderedNames = [];
              for (const [slug, names] of Object.entries(STATION_PRESET_POOLS)) {
                for (const name of names) {
                  if (BLOCKED_PRESETS.has(name)) {
                    throw new Error("Blocked preset included: " + name + " (" + slug + ")");
                  }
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
                  const shaderSrc = (preset.warp || "") + "\n" + (preset.comp || "");
                  const extSamplers = (shaderSrc.match(/sampler_[A-Za-z0-9_]+/g) || []).filter((s) => !BUILTIN_SAMPLERS.has(s));
                  if (extSamplers.length > 0) {
                    throw new Error("Preset references external texture sampler(s) " + extSamplers.join(",") + ": " + name);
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

              printf '%s\n' 'butterchurn@3.0.0-beta.5+curated-168-v3' > "$out/.stamp"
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
