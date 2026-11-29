# Windows PC and handheld acceptance

Use the same candidate build on two Windows devices and a disposable game entry with two save paths. Keep an independent copy of each starting save outside the configured roots. Record the candidate commit, app version, installer type and Windows versions. Keep paths and labels in the same order on both machines. Use a test account/project for writes and a second test account for the isolation check.

| Step | Action | Passing observation |
|---|---|---|
| 1. Installer and account | Install on A and B, sign into the same test account, configure each machine's local folders, reopen from tray. | Both display the expected game and correct local folders. Sign-out and sign-in return to the appropriate screen. |
| 2. Database selection | An authorized operator reads the build configuration and deployed Rules for the intended named database. During a test sync, inspect the corresponding test document in Firestore. | The build selects `savegame`, and the revision on `users/<test-google-id>/syncMeta/v2-…` advances in that database. On device B, switch to the second test account and verify that the first account's game library and saves disappear. Sign back into the first account before the round trip. |
| 3. Round trip | On PC A create a checkpoint, exit, sync, then use Play on handheld B. Advance to another checkpoint, exit and sync. Return to A. | Each device opens the expected checkpoint in-game. After the return sync each reports the latest revision for this game. |
| 4. Offline conflict | From that shared baseline disconnect both devices and advance each separately. Reconnect and sync A then B. Preserve both copies before choosing a direction. | B stops for a conflict. Its local game still opens at its own offline checkpoint. After explicitly choosing a copy and syncing both, the selected checkpoint opens on both. |
| 5. Transfer interruption | Include a disposable file over 5 MiB alongside small files. Disconnect the receiving device during transfer, then reconnect and retry. | A failed transfer leaves live saves usable. The retry finishes and both devices can load the expected checkpoint. |
| 6. Backup and recovery | Create a named snapshot of the published cloud state spanning both folders. Change and sync the test files, then restore the snapshot. In a separate disposable trial interrupt local application and restart sync. | Restoring recovers both folders. A pending journal recovers the save set and baseline together, or explicitly stops for review if a file was edited after interruption. Record a missed interruption window as untested. |
| 7. Startup and battery | With B on AC and its local save unchanged, publish a newer checkpoint on A and start B with auto-pull enabled. Repeat on battery with another newer checkpoint. | AC auto-pull fetches the newer checkpoint after the startup check. On battery the check reports cloud status and the save stays local until manual sync or another eligible pull. |
| 8. Deletion | Delete one previously synced disposable file on A, sync A then B, then restore the named snapshot. | B removes the tracked file. The restore recovers the file and its original bytes. |

### Recording a diagnostic snapshot

With SyncSaveGame closed on the device being inspected, use Node.js 22 or newer and this repository's script. In PowerShell, point the argument at the selected game's metadata directory. The two directory names below are placeholders for the hashed names inside the app's data directory.

```powershell
$store = Join-Path $env:APPDATA 'com.nguyenquocvuong.SyncSaveGame\sync-v2\ACCOUNT_HASH\GAME_HASH'
node scripts/sync-diagnostics.mjs "$store"
```

The command reads metadata from one device and prints a timestamped JSON log to stdout. Capture it before and after a failing step. It includes the readable baseline revision, entry count, presence of a pending directory and number of archived recovery directories. An absent baseline can be expected before the first sync. An invalid or unreadable baseline warrants inspection before further changes. A pending directory alone cannot establish whether an interrupted write occurred. The log omits account IDs, game IDs, filenames, hashes and credential data. Comparing revisions complements the in-game checkpoint and file-integrity checks.

| Build / date | Case | Device A / B | Expected and observed checkpoint or result | Diagnostic revisions | Pass / fail / untested |
|---|---|---|---|---|---|
| | | | | | |

### Handling failures

Close the game on both devices and pause further syncs for the affected entry. Preserve the live saves and the complete affected game's `sync-v2` directory privately before attempting recovery. For conflicts, identify the wanted offline checkpoint on a separate copy before choosing Push or Restore. For a damaged baseline or stopped journal recovery, follow [the local recovery procedure](cross-device-sync.md#local-transactions-and-recovery). Verify recovered files by opening the game against a disposable copy. Record the first failing case, application version, observed revision and sanitized diagnostics.

For sign-in or database access failures check the intended build, account and named database using [account activation](account-security.md) and [database verification](firestore-named-database.md). Keep live cloud configuration changes and release approval separate from this test record. A candidate with observed save loss, unhandled conflict or failed recovery needs a fix and a repeat of the affected cases.
