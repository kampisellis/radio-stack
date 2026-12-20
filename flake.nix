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

          opusDecoderSrc = pkgs.fetchurl {
            url = "https://registry.npmjs.org/opus-decoder/-/opus-decoder-0.7.12.tgz";
            hash = "sha512-6zpHFDi/MhYvMwyYiuJPqJ2lcRkfm7wHblSvT3lUtx/kLvHkunoe/rhTn1dLKxqVGLeQj3gQi7CnR0N2p3RuOg==";
          };

          opus-decoder-vendor = pkgs.stdenvNoCC.mkDerivation {
            pname = "opus-decoder-vendor";
            version = "0.7.12";

            dontUnpack = true;
            dontBuild = true;

            nativeBuildInputs = [ pkgs.nodejs-slim ];

            installPhase = ''
              runHook preInstall
              mkdir -p "$out" tmp/opus
              tar -xzf "${opusDecoderSrc}" -C tmp/opus

              # Convert pinned UMD bundle into a strict-CSP, Worker-safe ES Module exporting OpusDecoder only:
              # - strip missing sourceMappingURL comment
              # - strip OpusDecoderWebWorker + WASMAudioDecoderWorker (removes blob: URL / Worker references
              #   and prevents ReferenceError/TypeError in WorkerGlobalScopes where self.Worker is undefined)
              # - verify 0 eval / new Function / Blob / createObjectURL / Worker / importScripts
              # - empirically instantiate OpusDecoder WASM in Node before installing
              node --input-type=module - "tmp/opus/package/dist/opus-decoder.min.js" "$out/opus-decoder.min.js" <<'EOF'
              import { readFileSync, writeFileSync } from "node:fs";
              import { pathToFileURL } from "node:url";

              const [inPath, outPath] = process.argv.slice(2);
              let code = readFileSync(inPath, "utf8")
                .replace(/^\/\/# sourceMappingURL=.*$/gm, "")
                .trim();

              const umdHead = "var i,t;i=this,t=function(i,t){";
              if (!code.includes(umdHead)) {
                throw new Error("Expected opus-decoder UMD header anchor not found");
              }
              code = code.replace(umdHead, "const __opusExports = {};\n(function(i){");

              const workerStart = "class h extends((()=>globalThis.Worker||t)()){";
              const workerEnd = 'const r=(i,t)=>{Object.defineProperty(i,"name",{value:t})};';
              const wsIdx = code.indexOf(workerStart);
              const weIdx = code.indexOf(workerEnd);
              if (wsIdx === -1 || weIdx === -1 || weIdx <= wsIdx) {
                throw new Error("Expected opus-decoder WebWorker base class anchors not found");
              }
              code = code.slice(0, wsIdx) + code.slice(weIdx);

              const umdTail =
                'class o extends h{constructor(i){super(i,"opus-decoder",M,n)}async decodeFrame(i){return this.X("decodeFrame",i)}async decodeFrames(i){return this.X("decodeFrames",i)}}r(M,"OpusDecoder"),r(o,"OpusDecoderWebWorker"),i.OpusDecoder=M,i.OpusDecoderWebWorker=o},"object"==typeof exports&&"undefined"!=typeof module?t(exports,require("@eshaz/web-worker")):"function"==typeof define&&define.amd?define(["exports","@eshaz/web-worker"],t):t((i="undefined"!=typeof globalThis?globalThis:i||self)["opus-decoder"]={},i.Worker);';
              if (!code.endsWith(umdTail)) {
                throw new Error("Expected opus-decoder UMD tail anchor not found");
              }
              code =
                code.slice(0, -umdTail.length) +
                'r(M,"OpusDecoder"),i.OpusDecoder=M;})(__opusExports);\n' +
                "export const OpusDecoder = __opusExports.OpusDecoder;\n" +
                "export default OpusDecoder;\n";

              const forbidden = [
                /\beval\s*\(/,
                /\bnew\s+Function\b/,
                /\bcreateObjectURL\b/,
                /\bnew\s+Blob\b/,
                /\bnew\s+Worker\b/,
                /\bimportScripts\b/,
                /sourceMappingURL/,
              ];
              for (const re of forbidden) {
                if (re.test(code)) {
                  throw new Error("Forbidden CSP pattern found in vendored opus-decoder: " + re);
                }
              }

              writeFileSync(outPath, code, "utf8");

              // Empirical WASM instantiation verification
              const mod = await import(pathToFileURL(outPath).href);
              if (typeof mod.OpusDecoder !== "function") {
                throw new Error("OpusDecoder export missing or not a constructor");
              }
              const dec = new mod.OpusDecoder({ sampleRate: 48000, channels: 2 });
              await dec.ready;
              if (typeof dec.decodeFrames !== "function" || typeof dec.reset !== "function") {
                throw new Error("OpusDecoder instance missing expected methods");
              }
              dec.free();
              EOF

              printf '%s\n' 'opus-decoder@0.7.12-esm-v1' > "$out/.opus-stamp"
              runHook postInstall
            '';

            meta = with pkgs.lib; {
              description = "Pinned strict-CSP ESM WASM Opus decoder (libopus)";
              license = licenses.mit;
              platforms = platforms.all;
            };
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

              # Build deterministic custom curated preset pack (only the exclusive station presets from base/extra/md1/nonMinimal/image)
              node --input-type=module - "${./frontend/js/preset-pools.js}" "tmp/presets/package/dist" "$out/butterchurn-presets.min.js" <<'EOF'
              import { readFileSync, writeFileSync } from "node:fs";
              import { join } from "node:path";
              import { pathToFileURL } from "node:url";
              import vm from "node:vm";

              const [poolsPath, distDir, outPath] = process.argv.slice(2);
              const { STATION_PRESET_POOLS } = await import(pathToFileURL(poolsPath).href);

              const packs = ["base", "extra", "md1", "nonMinimal", "image"];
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
                  const eelSrc = (preset.init_eqs_eel || "") + "\n" + (preset.frame_eqs_eel || "");
                  if (/\b(?:invert|solarize|brighten)\s*=/.test(eelSrc)) {
                    throw new Error("Preset failed dynamic flash/invert EEL safety check: " + name);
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

              printf '%s\n' 'butterchurn@3.0.0-beta.5+curated-192-v4' > "$out/.stamp"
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
              cp -r "${opus-decoder-vendor}/." "$out/vendor/"
              rm -f "$out/vendor/.stamp" "$out/vendor/.opus-stamp"
              runHook postInstall
            '';

            meta = with pkgs.lib; {
              description = "Static vanilla HTML5/CSS/JS frontend for multi-station web radio";
              platforms = platforms.all;
            };
          };
        in
        {
          inherit
            radio-api
            radio-frontend
            butterchurn-vendor
            opus-decoder-vendor
            ;
          default = radio-api;
        }
      );

      devShells = forAllSystems (
        { pkgs, ... }:
        let
          vendorPkg = self.packages.${pkgs.stdenv.hostPlatform.system}.butterchurn-vendor;
          opusVendorPkg = self.packages.${pkgs.stdenv.hostPlatform.system}.opus-decoder-vendor;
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
              if [ -d frontend ]; then
                mkdir -p frontend/vendor
                if ! cmp -s "${vendorPkg}/.stamp" frontend/vendor/.stamp 2>/dev/null; then
                  cp -f "${vendorPkg}/butterchurn.min.js" frontend/vendor/butterchurn.min.js
                  cp -f "${vendorPkg}/isSupported.min.js" frontend/vendor/isSupported.min.js
                  cp -f "${vendorPkg}/butterchurn-presets.min.js" frontend/vendor/butterchurn-presets.min.js
                  cp -f "${vendorPkg}/.stamp" frontend/vendor/.stamp
                fi
                if ! cmp -s "${opusVendorPkg}/.opus-stamp" frontend/vendor/.opus-stamp 2>/dev/null; then
                  cp -f "${opusVendorPkg}/opus-decoder.min.js" frontend/vendor/opus-decoder.min.js
                  cp -f "${opusVendorPkg}/.opus-stamp" frontend/vendor/.opus-stamp
                fi
                chmod 0644 frontend/vendor/* frontend/vendor/.stamp frontend/vendor/.opus-stamp 2>/dev/null || true
              fi
            '';
          };
        }
      );

      formatter = forAllSystems ({ pkgs, ... }: pkgs.nixfmt);
    };
}
