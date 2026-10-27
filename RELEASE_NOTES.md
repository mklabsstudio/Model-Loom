# Model Loom 0.1.4

Collapsed thinking and tool calls now use a compact text layout on macOS and Windows.

## Changed

- Replaced wide, bordered tool cards in their collapsed state with small, muted text rows that fit their contents.
- Reduced spacing and used the interface font for collapsed tool names and arguments.
- Added a small disclosure arrow after the text; it rotates when the details are expanded.
- Removed the green status dot from completed, collapsed tool calls. Running and failed calls retain visible status indicators.
- Long tool names and arguments are truncated to keep narrow chat windows from overflowing.
- Added visible keyboard-focus outlines to thinking and tool summaries.

Expanded tool cards continue to show their full inputs and results.

## Validation

- Checked light and dark themes and a narrow window in Electron.
- Verified compact row dimensions, running/error indicators, and expanding and collapsing details.
- Checked that both platform packages contain the updated stylesheet and required native binaries.

## Downloads

- **Windows 10/11 x64:** `Model-Loom-Setup-0.1.4.exe`
- **macOS Apple Silicon:** `Model-Loom-0.1.4-mac-arm64.zip` — unzip and move Model Loom.app to Applications.
- `SHA256SUMS.txt` contains the download checksums.

The Windows installer is unsigned. The macOS app is signed with a development certificate and is not notarized.

Source code is available from the `v0.1.4` tag on the `public` branch.
