# Model Loom 0.1.5

Switching an existing chat from **Ask before changes** to **Allow everything** now applies the selected mode to the running agent. Stopping the chat and continuing keeps the successfully applied mode.

## Fixed

- Make bypass permissions available when starting a session, so it can be selected later without restarting the chat. This also applies to newly started Multi AI member sessions.
- Update the chat's permission state only after the SDK accepts the change.
- If the SDK rejects a permission change, restore the actual mode in the composer and show the error instead of silently displaying the requested mode.
- Report a permission change attempted after a chat has ended.

## Downloads

- **macOS Apple Silicon:** `Model-Loom-0.1.5-mac-arm64.zip`. Extract and copy Model Loom.app to Applications.
- **Windows x64:** `Model-Loom-Setup-0.1.5.exe`. Run the installer.
- **Checksums:** `SHA256SUMS.txt`.

Fully quit Model Loom before replacing or updating it. Existing agent processes need to restart to use this fix.

## Validation

- Syntax checks passed; 53 tests passed and one Windows-only test was skipped on macOS.
- Confirmed the permission-mode failure and successful switch using the installed Claude Agent SDK without making a model request.
- Verified that both packaged applications contain the permission fixes and version 0.1.5.
- macOS signature verification, packaged interface smoke checks, terminal startup and ZIP integrity checks passed.
- Windows x64 installer built successfully; Windows execution was not tested on this macOS host.
