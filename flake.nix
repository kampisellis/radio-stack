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

            installPhase = ''
              runHook preInstall
              mkdir -p "$out" tmp/bc tmp/presets
              tar -xzf "${butterchurnSrc}" -C tmp/bc
              tar -xzf "${butterchurnPresetsSrc}" -C tmp/presets

              # Static ESM build with embedded WASM (strip missing sourceMappingURL comment)
              sed '/^\/\/# sourceMappingURL=/d' tmp/bc/package/dist/butterchurn.min.js > "$out/butterchurn.min.js"
              sed '/^\/\/# sourceMappingURL=/d' tmp/bc/package/dist/isSupported.min.js > "$out/isSupported.min.js"

              # Wrap pinned WASM-compatible base preset pack (93 presets, EEL/WASM only) as native ESM
              {
                printf '%s\n' '/* butterchurn-presets@3.0.0-beta.4 (base pack, WASM EEL) — ESM wrapper */'
                printf '%s\n' 'const __bcMod = { exports: {} };'
                printf '%s\n' '(function (module, exports) {'
                cat tmp/presets/package/dist/base.min.js
                printf '\n%s\n' '})(__bcMod, __bcMod.exports);'
                printf '%s\n' 'const __bcPresets = (__bcMod.exports && __bcMod.exports.default) || __bcMod.exports || {};'
                printf '%s\n' 'export function getPresets() { return __bcPresets; }'
                printf '%s\n' 'export default { getPresets };'
              } > "$out/butterchurn-presets.min.js"

              printf '%s\n' 'butterchurn@3.0.0-beta.5+presets@3.0.0-beta.4' > "$out/.stamp"
              runHook postInstall
            '';

            meta = with pkgs.lib; {
              description = "Pinned Butterchurn WASM ESM bundle and base preset pack";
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
