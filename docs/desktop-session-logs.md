# Reviewing a desktop session

The primary Electron process creates a new file under `logs/sessions` in its user data directory at each launch. A session covers the time the app is open, including time spent offline. Each line is an independent JSON record. Measurements continue when the application log is quiet or filtered.

On Windows, use PowerShell to view the last record for the five most recent launches across development and installed profiles.

```powershell
Get-ChildItem "$env:APPDATA\Electron\logs\sessions", "$env:APPDATA\OpenDevBot\logs\sessions" -Filter '*.jsonl' -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending |
    Select-Object -First 5 |
    ForEach-Object { Get-Content -LiteralPath $_.FullName -Tail 1 | ConvertFrom-Json } |
    Format-List
```

- Expect a `start` record, a `sample` about once per minute and a `shutdown` summary on normal exit. A missing summary can mean the app is still running, was interrupted, or could not write the file. Timestamps use UTC.
- Compare `heapMiB` (main JavaScript heap in use), `rssMiB` (main process resident memory) and `desktopMiB` (sum of Electron process working sets). Shared pages can appear in multiple working sets. Peaks are sampled maxima and can miss short spikes. Compare readings after the dashboard has loaded.
- `state.chatConnected` is null when there is no chat client, including after cleanup. Disconnect counts are cumulative notifications from the chat client and EventSub listeners. A reconnect between samples can raise a counter while chat still appears connected.
- `warnings` and `errors` count emitted log entries. Check the same UTC interval in `opendevbot.log` and `opendevbot-errors.log` for details. A nonzero `writeFailures` means earlier records may be missing.

Session files contain numeric metrics and connection state. They stay local until removed. Archive older files as needed. A 4½-hour session typically produces about 100 KiB.
