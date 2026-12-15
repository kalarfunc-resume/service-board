# ServiceBoard

A local-first operations dashboard for managing services on a Windows machine. It keeps service status, dependency trees, logs, port usage and MCP capabilities in one place, using a five-layer taxonomy that separates runtime services from compile-time assets.

## Features

- **Service catalog** — static cards in `data/services/` (filename = service id) plus runtime registrations
- **Five-layer model** — aggregation, public apps, business services, middleware and infrastructure; layer names and order come from `data/services/_meta.json`
- **Live status** — unified probes for HTTP, TCP, Redis, MySQL, PostgreSQL, WSL and Node self-checks
- **Dependency graph** — strong dependencies (`requires`) and soft links (`dependsOn`), with cascade start/stop hints
- **Log viewer** — per-service logs with rule-based highlighting and search
- **Port registry** — fixed ports, occupancy detection and a desktop launcher
- **MCP integration** — generated tool manifests for AI clients
- **Zero frontend build** — plain HTML/CSS/JS; the only backend dependencies are `express` and `ejs`

## Quick Start

Requirements: Node.js >= 18 and Windows (for the PowerShell scripts and desktop launcher).

```powershell
npm install
.\start.ps1
```

Then open the address printed by the launcher (the fixed default is port {{PORT}}). The platform address is fixed on purpose: bookmarks, the desktop shortcut and the launcher all point to it. Its real value lives in the ignored local config, not in this repository.

To create a desktop shortcut:

```powershell
.\scripts\create-desktop-shortcut.ps1
```

## Configuration

This repository contains **sanitized templates only**. The real data never leaves the machine; `data-simple/` ships 5 fictional demo services (one per layer) to show layering and the dependency tree:

| Tracked template | Ignored real file | Purpose |
| --- | --- | --- |
| `config-simple/board.json` | `config/board.json` | listen address, port, event bus, authentication |
| `config-simple/daemon.json` | `config/daemon.json` | OS daemon keepalive list |
| `config-simple/local.example.json` | `config/local.json` | machine paths for maintenance scripts |
| `data-simple/services/*.json` | `data/services/*.json` | one card per managed service |
| `data-simple/services/_meta.json` | `data/services/_meta.json` | layer/domain labels, path roots |
| `data-simple/services/_capabilities/*.json` | `data/services/_capabilities/*.json` | discovered MCP/skill capabilities |
| `data-simple/assets/{mcp,skills}.json` | `data/assets/{mcp,skills}.json` | capability registrations |
| `data-simple/dictionary.json` | `data/dictionary.json` | status/type vocabulary |
| `data-simple/logrules.json` | `data/logrules.json` | log parsing rules |

Loaders read the real `data/` and `config/` first and fall back to `data-simple/` and `config-simple/`; UI/API edits always write to `data/`, which is fully gitignored. The whole `data/` tree (including `run/`, `history/`, `metrics/`, `packages/` and `secrets/`) and the whole `config/` tree stay local. Code-level fallbacks (fixed platform port and bus port) remain for a fresh clone to start.

To set up a new machine, copy both template trees into their local counterparts and replace `{{PROJECTS_ROOT}}`, `{{ENV_ROOT}}`, `{{ASSETS_ROOT}}`, `{{WSL_ROOT}}` and `{{PORT}}` with real values:

```powershell
Copy-Item -Recurse data-simple data
Copy-Item -Recurse config-simple config
Rename-Item config\local.example.json config\local.json
```

Service credentials under `data/secrets/` are never committed either.

## Documentation

Full documentation lives in [`docs/README.md`](docs/README.md) (Chinese): operations guide, architecture, service topology, registration schema and packaging.

## License

Private project; no license file is provided.
