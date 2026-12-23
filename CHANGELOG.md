# Changelog

All notable changes follow [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.1.12] - 2026-12-23

### Added

- Opt-in-by-default `automation.wakeOnComplete` (default `true`, existing saved polling interval untouched). When the background tick discovers a task's first terminal state it queues one transient internal event in the original stored session using WhaleLife's `ctx.sessions.enqueueTransient` with `permission: full`, so the Agent can immediately fetch assets and deliver via `qq_send_gallery`/`qq_send_message` even if its earlier turn already ended.
- Persistent wake ledger on task records (`armed → pending → queued → running → delivered`), unique queue key per task, `beforeRun` cancellation when the original turn already observed the terminal receipt, legacy completed-task migration that never replays old deliveries, and a two-attempt bound for enqueue/run failures.
- Internal wake instructions forbid regeneration and unbounded gallery/vision probing; delivery failure may retry at most once then report honestly. Wake messages contain only task id, status, asset count and fixed instructions—never prompts, filenames, seeds or credentials.

### Tests

- Background completion wakes owning session once; foreground completion does not enqueue; `beforeRun` cancels after original-turn acknowledgement; disabled/no-session/legacy tasks never wake; failed task sends failure guidance; enqueue failures stop after two attempts.

## [0.1.11] - 2026-12-23

### Fixed

- Workflow analysis v2: empty standard `CLIPTextEncode` / linked `PrimitiveStringMultiline` placeholders are now valid editable prompt targets, so exported templates (MJ, Krea 2 and similar) can receive the Agent's positive prompt and an independent negative when one exists. `ConditioningZeroOut` negatives and partial `KSamplerAdvanced` intervals remain protected.
- Follow `SamplerCustom` / `SamplerCustomAdvanced` through a standard `BasicGuider.conditioning`; recognize the explicit `MiniMaxH3Unified.prompt → CR Text.text` adapter and expose only its prompt input, never opaque `media_state`.
- Resolve literal numeric primitives feeding standard sampler `steps`, `cfg`, `denoise` and seeds without guessing switch/expression nodes. Custom sampling exposes standard helper controls only: `RandomNoise.noise_seed`, `KSamplerSelect.sampler_name`, `BasicScheduler.steps/denoise/scheduler`; custom CFG stays fixed.
- Idle shutdown now stops only plugin-started processes. Manually started / adopted instances are never touched by the timer even when the manual-stop permission is enabled; that setting now applies only to an explicit “Stop now” action.
- Before idle-stopping an owned backend, the plugin reads ComfyUI `/queue`. Active manually queued/running work renews the idle window; an unreachable or unexpected queue response fails safe and skips automatic shutdown.

### Documentation

- Updated settings overview/help, field reference, manual boundaries, troubleshooting and security notes. This version is included in the public v0.1.12 release.

## [0.1.10] - 2026-12-22

### Changed

- Community release preparation with no functional or data-format changes from 0.1.9.
- Replaced machine-specific absolute paths in the manual and drive-letter examples in Settings placeholders with generic installation-directory placeholders. Repository tests now use clearly synthetic `TestSandbox` Windows paths.
- Extended `.gitignore` to exclude `release/`, generated `*.wlpkg.gz` attachments and local `.artifacts/`; source control keeps only public source, documentation, examples and tests.
- Switched GitHub Actions verification to `windows-latest`, matching the tested and supported Windows x64 runtime, and made the staged-entry check native PowerShell.
- Added release-hygiene regression tests and produced the clean official `.wlpkg.gz` candidate alongside the manual-install ZIP.

## [0.1.9] - 2026-12-22

### Changed

- New local-only **Obsidian Glass** dark console theme: layered navy surfaces, teal/cyan accents, softer card borders, icon-led tabs, polished typography, buttons, badges, alerts, modal and scrollbars, plus 1080/900/650 px responsive breakpoints and reduced-motion support. No external fonts, scripts, styles or telemetry.
- Every editable control on the Settings page now has a one-sentence helper directly beneath it explaining what to enter, what it affects and its valid range/default/recommended choice. Import and workflow-edit modal fields and the SKILL.md editor received the same treatment.
- Overview copy and hierarchy clarified; workflow, asset and settings layouts refined while all existing element IDs/API behavior remain compatible. Clean distribution gets generic path examples only.
- Manual expanded with a UI tour and complete field-by-field reference for connection, automation, launch preflight, timeouts, generation limits, workflow import/edit and skill editing.

## [0.1.8] - 2026-12-22

### Added

- Settings page "检测静默启动" button backed by read-only `POST /plugins/comfy-atelier/api/runtime/preflight`: checks saved Windows platform, loopback URL, backend root, `main.py`, `python.exe`, sibling `pythonw.exe`, and Desktop's generated model mapping without spawning, touching the network, or saving config.
- Preflight result panel shows pass/fail chips, a short actionable sentence for achieving silent launch, and a real one-click option when possible: enable `auto` if silent is supported but another mode is selected; otherwise offer the non-silent fallback that actually exists (`python-console` when `python.exe` is available, or `executable` when only the configured `.exe` is available).
- New validated `local.launchMode = "python-console"`: deliberately launches the Python backend with `python.exe` (visible console) for hosts without `pythonw.exe`; all backend arguments and Desktop model mappings remain identical.

### Tests

- Preflight tests cover missing `pythonw.exe` → `PYTHONW_MISSING` with non-silent Python fallback, complete Python+pythonw support, supported-but-currently-non-silent selection, missing Python with launcher fallback, and remote URLs. Plugin contract test proves preflight returns HTTP 200 and never writes saved config.

## [0.1.7] - 2026-12-22

### Changed

- Agent-facing `atelier_generate` / `atelier_task_status` success receipts are now minimal: status, task id, asset count, plus only the gallery ids/send instruction needed to deliver an image. Seeds, dimensions, prompts, negative prompts, applied sampling parameters, filenames, timestamps, notes and warnings are no longer returned to the model; they remain intact in local task/asset indexes and the browser API.
- `atelier_assets` for the model returns only newest-first kind/time/gallery handle, never prompt, filename, applied parameters or local path. The authenticated browser asset list stays detailed.
- All media-delivery receipts include a strict user-reply rule: tool fields are internal, a successfully delivered image gets at most a very short confirmation such as “画好了，发你了。”, and no image description, parameter list, seed, filename, timing, task id or receipt text may follow. Failure notes are for one short natural sentence only.

## [0.1.6] - 2026-12-21

### Fixed

- Serialized the complete idle-check decision with the process-manager lock. A background tick that started before a manual/automatic launch could previously queue an unconditional idle stop; after startup renewed its use time, that stale queued stop killed the brand-new backend seconds later.
- The idle check now re-reads task activity and last-use time inside the lock, immediately before deciding to stop. Added a regression test where an expired-looking tick waits behind startup and must leave the newly owned process alive.

## [0.1.5] - 2026-12-21

### Fixed

- Windows launches the backend through `.venv/Scripts/pythonw.exe` when present, eliminating the visible black Python console window while keeping the same ComfyUI backend and ownership checks.
- Added an optional WhaleLife gallery handoff for generated images: `offerMedia` (current tool session) then the official `gallery_collect` tool; task receipts include `galleryIds` and direct `qq_send_gallery` instructions so an Agent can deliver the image instead of merely reporting a path.
- Handoff is idempotent per asset, retries through `atelier_task_status` / `atelier_assets` for earlier terminal tasks, and remain optional: without gallery or for video outputs the plugin explicitly reports that files are local-only.

## [0.1.4] - 2026-12-21

### Fixed

- Real ComfyUI Desktop 1.3.0 testing showed that launching `Comfy Desktop.exe` from a background service opens the dashboard but does not automatically start the Python backend, leaving port 8188 closed.
- Auto launch mode now prefers the installed backend `.venv` Python when `rootDir` is usable. For Desktop layouts, the plugin reads Desktop's generated installation and instance model-path configuration and passes `--extra-model-paths-config`, shared input/output directories and the instance's launch arguments, so shared models and custom nodes load correctly without manual GUI clicks.
- The `.exe` path remains an explicit/fallback option. Console wording and the manual now describe the real behavior.

## [0.1.3] - 2026-12-21

### Fixed

- Strip `ELECTRON_RUN_AS_NODE` / `ELECTRON_NO_ATTACH_CONSOLE` from the child environment when launching a configured `.exe`. WhaleLife hosts started from an Electron-based tool can inherit these switches, causing `Comfy Desktop.exe` to exit immediately as a plain Node process and the plugin to report a launcher exit before port 8188 is ready.
- Added a regression test proving the parent environment is not mutated and the flags are removed only from the executable-launch child environment.

## [0.1.2] - 2026-12-21

### Fixed

- Stopping an adopted local Comfy Desktop instance now also closes the verified Electron main process tree. Previously only the listening Python backend was terminated, freeing VRAM and taking the API offline while leaving the Desktop window and renderer processes alive.
- Parent-chain discovery is backed by an exact-path executable lookup fallback for Comfy Desktop; unrelated Electron/Python processes are still excluded.
- Stop toasts now distinguish full Desktop shutdown, backend-only fallback, and owned-instance shutdown.

## [0.1.1] - 2026-12-21

### Fixed

- Register read-only API endpoints with WhaleLife's GET-capable `ctx.web.page`; `ctx.web.api` is POST-only in the real host. This fixes the console showing blank default settings, repeated `startSeconds` validation errors, and `接口不存在` after saving.
- The mocked host contract test now models the real GET/POST registration split.

## [0.1.0] - 2026-12-21

### Added

- Self-contained ComfyUI REST bridge for local and remote endpoints.
- API-format workflow import, library, per-workflow activation switches and editable common parameters.
- Optional per-workflow skill packs (`SKILL.md` plus text reference files).
- Keyword-to-workflow context hints and Agent tools for catalog, skill reading, generation, task polling and asset browsing.
- Local ComfyUI launcher integration for installed backend Python or a configured executable, with verified ownership and idle shutdown.
- Independent, plugin-owned asset overview in the WhaleLife console.
- Unit and integration tests using only Node.js built-ins.
