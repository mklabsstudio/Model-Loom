# Model Loom 0.1.3

This release improves media previews on macOS and Windows and fixes revealing media files in Windows File Explorer.

## Added

- **Keyboard image navigation:** use Left Arrow and Right Arrow to switch between images in a chat, attached images, or images in the current Files folder. Repeated images are deduplicated, and navigation stops at the first and last image.
- **Context menus in previews:** right-click images, videos, and audio in an open preview or the Files panel to open the file, add it to the chat, or reveal it in Finder / File Explorer. Images also support Copy image and Save a copy.

## Fixed

- **Show in File Explorer on Windows:** corrected path handling for mixed forward/back slashes, trailing separators, drive roots, UNC paths, and filenames containing spaces or Unicode characters.
- **Preview keyboard and focus behavior:** Escape closes an open context menu before closing the preview. Adding media to the chat returns focus to the composer, and closing an image gallery restores the original focus.
- **Fast image switching in the Files panel:** an older preview request can no longer replace a newer image after rapid keyboard navigation.
- Arrow-key navigation respects text fields, modifier keys, and open context menus.

## Validation

- All 50 automated tests pass on Windows.
- Packaged Electron preview checks pass on macOS and Windows, covering media context menus, image navigation, boundary handling, focus restoration, and rapid switching.

## Downloads

- **Windows 10/11 x64:** `Model-Loom-Setup-0.1.3.exe`
- **macOS Apple Silicon:** `Model-Loom-0.1.3-mac-arm64.zip` — unzip and move Model Loom.app to Applications.
- `SHA256SUMS.txt` contains the download checksums.

The Windows installer is unsigned. The macOS app is signed with a development certificate and is not notarized.

Source code is available from the `v0.1.3` tag on the `public` branch.
