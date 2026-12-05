{
  description = "NixOS Integration browser extension (Firefox/Zen & Chromium/Helium), Native Messaging bridge, and CLI";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.11";
    bun2nix = {
      url = "github:nix-community/bun2nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  nixConfig = {
    extra-trusted-substituters = [
      "https://nix-community.cachix.org"
    ];
    extra-trusted-public-keys = [
      "nix-community.cachix.org-1:mB9FSh9qf2dCimDSUo8Zy7bkq5CX+/rkCWyvRCYg3Fs="
    ];
  };

  outputs = {
    self,
    nixpkgs,
    bun2nix,
  }: let
    supportedSystems = [
      "x86_64-linux"
      "aarch64-linux"
      "aarch64-darwin"
    ];
    forAllSystems = nixpkgs.lib.genAttrs supportedSystems;

    nativeHostName = "dev.niveri.nixos_integration";
    firefoxAddonId = "nixos-integration@niveri.dev";
    chromiumExtensionId = "hmeedgggkchagbfmnfcfkolmkpllfejg";
  in {
    packages = forAllSystems (system: let
      pkgs = import nixpkgs {inherit system;};
      inherit (pkgs) lib stdenv makeWrapper zip;
      bun2nixPkg = bun2nix.packages.${system}.default;
      bunDeps = bun2nixPkg.fetchBunDeps {
        bunNix = ./bun.nix;
      };

      src = lib.cleanSourceWith {
        src = ./.;
        filter = path: type: let
          base = baseNameOf (toString path);
        in
          !(builtins.elem base [
            "node_modules"
            "dist"
            "result"
            ".git"
            ".direnv"
          ]);
      };

      built = stdenv.mkDerivation {
        pname = "nixos-browser-integration-dist";
        version = "0.1.3";
        inherit src bunDeps;
        nativeBuildInputs = [
          bun2nixPkg.hook
        ];
        buildPhase = ''
          runHook preBuild
          bun run build
          runHook postBuild
        '';
        installPhase = ''
          runHook preInstall
          mkdir -p $out
          cp -r dist/* $out/
          runHook postInstall
        '';
      };

      firefox-unpacked =
        pkgs.runCommand "nixos-integration-firefox-unpacked" {
          passthru = {
            addonId = firefoxAddonId;
          };
        } ''
          mkdir -p $out
          cp -r ${built}/firefox/* $out/
        '';

      firefox-xpi =
        pkgs.runCommand "nixos-integration-firefox-xpi" {
          nativeBuildInputs = [zip];
          passthru = {
            addonId = firefoxAddonId;
            xpiPath = "nixos-integration.xpi";
          };
        } ''
          mkdir -p $out
          cp -r ${firefox-unpacked} ext
          chmod -R u+w ext
          find ext -exec touch -d "@0" {} +
          (cd ext && TZ=UTC zip -X -q -r "$out/nixos-integration.xpi" .)
        '';

      chromium-unpacked =
        pkgs.runCommand "nixos-integration-chromium-unpacked" {
          passthru = {
            extensionId = chromiumExtensionId;
          };
        } ''
          mkdir -p $out
          cp -r ${built}/chromium/* $out/
        '';

      native-host = stdenv.mkDerivation {
        pname = "nixos-browser-host";
        version = "0.1.3";
        dontUnpack = true;
        nativeBuildInputs = [makeWrapper];
        passthru = {
          hostName = nativeHostName;
          inherit firefoxAddonId chromiumExtensionId;
        };
        installPhase = ''
          runHook preInstall
          mkdir -p \
            $out/bin \
            $out/libexec/nixos-browser-host \
            $out/lib/mozilla/native-messaging-hosts \
            $out/share/chromium/native-messaging-hosts

          cp -r ${built}/host/* $out/libexec/nixos-browser-host/

          makeWrapper ${lib.getExe pkgs.bun} $out/bin/nixos-browser-host \
            --add-flags "run" \
            --add-flags "$out/libexec/nixos-browser-host/index.js"

          cat > "$out/lib/mozilla/native-messaging-hosts/${nativeHostName}.json" <<EOF
          {
            "name": "${nativeHostName}",
            "description": "NixOS Integration Native Messaging Bridge",
            "path": "$out/bin/nixos-browser-host",
            "type": "stdio",
            "allowed_extensions": [
              "${firefoxAddonId}"
            ]
          }
          EOF

          cat > "$out/share/chromium/native-messaging-hosts/${nativeHostName}.json" <<EOF
          {
            "name": "${nativeHostName}",
            "description": "NixOS Integration Native Messaging Bridge",
            "path": "$out/bin/nixos-browser-host",
            "type": "stdio",
            "allowed_origins": [
              "chrome-extension://${chromiumExtensionId}/"
            ]
          }
          EOF
          runHook postInstall
        '';
        meta = {
          description = "Native Messaging bridge host for the NixOS Integration browser extension";
          mainProgram = "nixos-browser-host";
        };
      };

      browser-ctl = stdenv.mkDerivation {
        pname = "nixos-browser-ctl";
        version = "0.1.3";
        dontUnpack = true;
        nativeBuildInputs = [makeWrapper];
        installPhase = ''
          runHook preInstall
          mkdir -p $out/bin $out/libexec/nixos-browser-ctl
          cp -r ${built}/cli/* $out/libexec/nixos-browser-ctl/
          makeWrapper ${lib.getExe pkgs.bun} $out/bin/nixos-browser-ctl \
            --add-flags "run" \
            --add-flags "$out/libexec/nixos-browser-ctl/index.js"
          runHook postInstall
        '';
        meta = {
          description = "CLI client for querying and automating browsers via NixOS Integration";
          mainProgram = "nixos-browser-ctl";
        };
      };
    in {
      inherit
        firefox-unpacked
        firefox-xpi
        chromium-unpacked
        native-host
        browser-ctl
        ;
      default = browser-ctl;
    });

    checks = forAllSystems (system: let
      pkgs = import nixpkgs {inherit system;};
      inherit (pkgs) lib stdenv;
      bun2nixPkg = bun2nix.packages.${system}.default;
      bunDeps = bun2nixPkg.fetchBunDeps {
        bunNix = ./bun.nix;
      };
      src = lib.cleanSourceWith {
        src = ./.;
        filter = path: type: let
          base = baseNameOf (toString path);
        in
          !(builtins.elem base [
            "node_modules"
            "dist"
            "result"
            ".git"
            ".direnv"
          ]);
      };
    in {
      typecheck-and-tests = stdenv.mkDerivation {
        pname = "nixos-browser-integration-check";
        version = "0.1.3";
        inherit src bunDeps;
        nativeBuildInputs = [
          bun2nixPkg.hook
        ];
        buildPhase = ''
          runHook preBuild
          bun run check
          runHook postBuild
        '';
        installPhase = ''
          mkdir -p $out
          touch $out/passed
        '';
      };

      firefox-xpi = self.packages.${system}.firefox-xpi;
      chromium-unpacked = self.packages.${system}.chromium-unpacked;
      native-host = self.packages.${system}.native-host;
      browser-ctl = self.packages.${system}.browser-ctl;
    });

    devShells = forAllSystems (system: let
      pkgs = import nixpkgs {inherit system;};
    in {
      default = pkgs.mkShell {
        packages = [
          pkgs.bun
          bun2nix.packages.${system}.default
          pkgs.zip
          pkgs.alejandra
        ];
      };
    });

    overlays.default = _final: prev: {
      nixos-browser-extension = self.packages.${prev.stdenv.hostPlatform.system};
    };
  };
}
