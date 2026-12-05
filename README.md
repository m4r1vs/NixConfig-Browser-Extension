# NixOS Integration Browser Extension

General-purpose browser integration extension for **Firefox / Zen** and **Chromium / Helium**, built with **Bun + TypeScript** and packaged as a Nix flake using `bun2nix`.

## Architecture

- **Extension (`src/extension/`)**: Cross-browser MV3 WebExtension with an extensible RPC feature router (`src/extension/router.ts`):
  - `core`: `ping`, `tabs.active`, `tabs.list`
  - `extract`: `page.extractActive`, `page.extractTab`, `page.extractUrl` (runs `defuddle/full` on demand inside the authenticated browser tab)
  - `actions`: Toolbar popup & hotkey (`Alt+Shift+R`) dynamically populated from Nix-managed `~/.config/nixos-browser-integration/actions.json`
- **Native Messaging Host (`src/host/`)**: `nixos-browser-host` bridges browser stdio Native Messaging to a per-browser Unix domain socket (`$XDG_RUNTIME_DIR/nixos-browser-bridge/bridge-<pid>.sock`), tracking window focus events so multi-browser setups (e.g. Zen + Helium) target the most recently focused browser without WM hacks.
- **CLI (`src/cli/`)**: `nixos-browser-ctl` discovers live browser sockets, prunes dead ones, and exposes `status`, `active-tab`, `list-tabs`, `extract`, and `extract-url`.

## Flake Outputs

- `packages.<system>.firefox-xpi` — packed unsigned `.xpi` (`nixos-integration@niveri.dev`) for Zen / Firefox enterprise policy installation
- `packages.<system>.firefox-unpacked` — unpacked Firefox extension directory
- `packages.<system>.chromium-unpacked` — unpacked Chromium extension directory with pinned `"key"` (`hmeedgggkchagbfmnfcfkolmkpllfejg`)
- `packages.<system>.native-host` — `nixos-browser-host` binary plus Firefox (`lib/mozilla/native-messaging-hosts/`) and Chromium (`share/chromium/native-messaging-hosts/`) manifests
- `packages.<system>.browser-ctl` (`default`) — `nixos-browser-ctl` CLI
- `checks.<system>.*` — `tsc --noEmit`, `bun test`, and all package builds

## Development

```bash
nix develop
bun run check
bun run build
nix flake check
```

When updating dependencies:

```bash
bun install
# Note: until bun2nix supports lockfileVersion 2, keep lockfileVersion: 1 in bun.lock
bun2nix -o bun.nix
```
