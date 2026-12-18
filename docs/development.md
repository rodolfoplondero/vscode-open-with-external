# Development and validation

## Prerequisites

- Windows 10/11 (for native discovery and launch testing)
- Node.js 22 or later and npm

## Build, test, and package

```sh
npm ci
npm test
npm run package
```

Press `F5` in VS Code to launch an Extension Development Host. Packaging outputs `open-with-external-<version>.vsix`.

## Project structure

- `src/extension.ts`: menus, Quick Pick, and VS Code integration.
- `src/command.ts`: command flow, validation, and fallback.
- `src/windows.ts`: JSON transport and response validation.
- `src/compatibility.ts`: conservative DOCX editor filtering.
- `src/preload.ts`: sequential background work and foreground priority.
- `src/workspace.ts`: bounded workspace search and exclusions.
- `scripts/bridge.ps1`: PowerShell 5.1 entry point.
- `scripts/Associations.cs`: Windows COM/Shell APIs.
- `test/`: automated command, transport, compatibility, and VS Code adapter tests with simulated OS and editor boundaries.

## Architecture notes

### Application discovery and launch

The extension queries `SHAssocEnumHandlers` for the file extension using `ASSOC_FILTER_RECOMMENDED`, reads application names through `IAssocHandler`, and launches the selected handler through `IDataObject`. File paths and handler IDs are sent as JSON over PowerShell's standard input without command-line interpolation.

`list` and `open` requests run through a single persistent Windows PowerShell 5.1 STA worker (`bridge.ps1 -Worker`) that compiles `Associations.cs` once per window and exchanges single-line JSON over stdin/stdout, avoiding repeated PowerShell startups and C# compilations. `native` dialog requests run in a one-shot process with no timeout so an open Windows dialog never blocks discovery.

### Caching and background preloading

- Cached application lists live in memory for the current VS Code window, keyed by lowercase file extension.
- Expiration starts when discovery finishes; reading from cache does not extend it. After expiry, the previous list is shown immediately and refreshed in place in the background.
- Empty results, errors, cancelled queries, and extensionless files are not cached. Changing `openWithExternal.cacheDurationMinutes`, failing to launch, or closing the native Windows dialog clears the relevant cache.
- Background preloading scans at most **5,000 matching file paths** across local workspace roots per pass, picking one accessible file per configured extension. It respects `files.exclude` and `search.exclude` (including conditional sibling rules) and always skips `.git`, `node_modules`, `.venv`, `venv`, `dist`, and `build`.
- Preloading reads filenames and metadata only (never file contents), runs one query at a time, and yields immediately to foreground Open With requests. Switching to a tab also queues a background query if its extension is in `preloadExtensions`.

## CI and release

The **Test, package and release** workflow (`.github/workflows/ci-release.yml`) runs on Windows with Node.js 22 for pull requests, pushes to `main`, matching `v*` tags, and manual dispatches:

- Compiles TypeScript, runs tests, builds a versioned VSIX, verifies settings and activation in an isolated directory against a mocked VS Code API, and uploads the VSIX artifact for 14 days.
- Pushing a tag matching `package.json` (for example `v0.2.3`) publishes a GitHub Release with the VSIX attached using `GITHUB_TOKEN`. Tag/version mismatches fail the workflow, and existing release assets are preserved on reruns.
- With the `PUBLISH_TO_STORES` repository variable set to `true` (or via manual dispatch with `publish_marketplaces` enabled), the workflow publishes the verified VSIX to Visual Studio Marketplace (OIDC Trusted Publishing) and Open VSX (`OVSX_PAT` secret). PR builds never publish. See the [publishing guide](publishing.md) for registry setup.

## Manual Windows verification checklist

Automated tests run on Windows with simulated OS and editor boundaries, so they do not verify native discovery and launching on Windows PowerShell 5.1. Before distributing a release, verify on Windows 10/11:

- Install the VSIX and check Explorer, editor, editor tab menus, and the Command Palette.
- Open `.txt`, `.png`, `.pdf`, and another format with multiple registered applications.
- Open a `.docx` file with Word and another supported office suite installed; verify generic handlers (including Notepad) are absent.
- Try a `.docx` file with no recognized editor installed and check the fallback message.
- Test traditional and Microsoft Store applications both on first launch and while already running (including DDE-based apps).
- Test paths containing spaces, accented characters, `&`, brackets, and apostrophes.
- Cancel the picker and native dialog without opening the file.
- Search for an unlisted application and verify **Choose Another Application in Windows…** remains visible.
- Open an uncached format and verify the picker appears immediately with a progress bar; press `Esc` before completion, then invoke the command again.
- After `cacheDurationMinutes` elapses, open the picker and verify the previous list appears immediately and updates in place.
- Invoke the command while a picker or Windows dialog is already open and verify the explanatory message.
- Change `cacheDurationMinutes` in Settings and verify reuse, expiry, **Refresh Applications**, and disabling with `0`.
- Open a local folder with several configured formats and verify background preloading, exclusions, disabling, and immediate foreground priority.
- Test an unknown extension and an extensionless file.
- Verify unsaved-file prompts (**Save and Open**, **Open Saved Version**, and cancel).
- Remove or change an association while the picker is open and verify the error message.
- Verify folders and remote/virtual files are rejected.
