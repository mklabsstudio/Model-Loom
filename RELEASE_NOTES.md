# Model Loom 0.1.8

A deleted chat now stays deleted.

## Fixed

- Deleting an open chat could bring it back to **Recent**: Claude Code, closing a moment after the chat file went to the Trash, wrote its last bookkeeping lines and recreated the file without a single message. Opening that entry failed with "No conversation found with session ID". Deleting now also stops the chat's session in the app and, for a few seconds afterwards, removes such a message-less file if it reappears; a file with messages is never touched.
- The chat list leaves out chat files that hold no message at all, so such entries left by earlier versions disappear as well.

## Downloads

- **macOS Apple Silicon:** `Model-Loom-0.1.8-mac-arm64.zip`. Extract and copy Model Loom.app to Applications.
- **Windows x64:** `Model-Loom-Setup-0.1.8.exe`. Run the installer.
- **Checksums:** `SHA256SUMS.txt`.

Fully quit Model Loom before replacing or updating it.

## Validation

- Reproduced in the app run from source with a separate profile: an open chat with a running Claude Code session was deleted from the chat list; its file came back without messages about 3 seconds later and was removed by the next check, and the chat never reappeared in the list.
- An entry left by an earlier version (a chat file with only bookkeeping lines) no longer appears in the list.
- Syntax checks passed; 64 tests passed and one Windows-only test was skipped on macOS.
- Both packaged applications contain version 0.1.8 with the fix.
- macOS signature verification, packaged interface smoke check and ZIP integrity check passed.
- Windows x64 installer built successfully; Windows execution was not tested on this macOS host.
