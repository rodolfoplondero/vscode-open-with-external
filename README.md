# Open With External Application

A **VS Code extension for Windows**: right-click a file, choose **Open With External Application…**, and pick an application from a searchable list.

![Right-click a file, search the application list and open the file](docs/media/demo.gif)

## Install

- **Visual Studio Marketplace (VS Code):** install from the [Marketplace listing](https://marketplace.visualstudio.com/items?itemName=rodolfoplondero.open-with-external), search for `rodolfoplondero.open-with-external` in **Extensions** (`Ctrl+Shift+X`), or run:
  ```powershell
  code --install-extension rodolfoplondero.open-with-external
  ```
- **Open VSX (VSCodium and compatible editors):** install from the [Open VSX listing](https://open-vsx.org/extension/rodolfoplondero/open-with-external).
- **Manual VSIX:** download `open-with-external-0.3.1.vsix` from [GitHub Releases](https://github.com/rodolfoplondero/vscode-open-with-external/releases) and install via **Extensions (`Ctrl+Shift+X`) → … → Install from VSIX…** or `code --install-extension .\open-with-external-0.3.1.vsix`.

Requires **Windows 10/11** (Windows PowerShell 5.1) and **VS Code 1.96+**. No Node.js or build tools are required.

## Usage

- Right-click a file in the **Explorer**, **editor**, or **editor tab** and choose **Open With External Application…**, or run **File: Open With External Application…** from the Command Palette (`Ctrl+Shift+P`) — works for both text editors and non-text tabs (images, PDFs, custom editors).
- The picker opens immediately, showing cached results if available while refreshing from Windows in the background, with the most recently used application for that file extension pinned to the top.
- Type to filter by application name and press `Enter` to open, or `Esc` to dismiss.
- Click the **Refresh Applications** (`↻`) button in the picker title bar to re-query Windows in place, or select **Choose Another Application in Windows…** to open the native Windows dialog (always available even while filtering).
- For unsaved files, choose **Save and Open**, **Open Saved Version**, or cancel.

## Settings

Search `@ext:rodolfoplondero.open-with-external` in VS Code Settings (`Ctrl+,`):

| Setting | Default | Description |
| --- | --- | --- |
| `openWithExternal.cacheDurationMinutes` | `5` | Minutes to reuse discovered applications per file extension in the current window (`0` disables caching). |
| `openWithExternal.preloadEnabled` | `true` | Preload application lists in the background for configured extensions found in local workspace folders (requires caching). |
| `openWithExternal.preloadExtensions` | 27 common formats | Extensions to preload (documents, text/data, code/web, images, `.drawio`, `.bpmn`). Leading dots and casing are ignored; an empty list disables preloading. |

Cached lists are stored only in memory for the current window and never read file contents. Expired lists still appear immediately and refresh in the background.

## Application discovery and DOCX filtering

Applications are discovered from the current user's Windows file associations without modifying default associations. Extensionless files open the native Windows dialog directly.

Because Windows can recommend generic apps (such as Notepad) for `.docx` files, the `.docx` picker only lists recognized document editors:

| Application | Executable |
| --- | --- |
| Microsoft Word | `WINWORD.EXE` |
| LibreOffice / Apache OpenOffice | `swriter.exe`, `soffice.exe` |
| WPS Writer | `wps.exe` |
| ONLYOFFICE Desktop Editors | `DesktopEditors.exe` |
| SoftMaker TextMaker | `textmaker.exe` |

To open a `.docx` file with another editor, select **Choose Another Application in Windows…**, which is not restricted by this list.

## Limitations

- Local Windows files only — network shares (UNC), WSL, SSH, containers, virtual file systems, folders, and unsaved untitled files are not supported.
- Corporate policies blocking PowerShell or `Add-Type` may prevent discovery and launching.
- Makes no network requests and collects no telemetry.

## License

MIT
