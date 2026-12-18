param(
  [Parameter(Mandatory = $true)][string]$LogPath,
  [int]$Linger = 3,
  [string]$ParentPid = '',
  [string]$Title = '',
  [int]$IdleTimeoutMinutes = 120
)

# pwsh replaces the zellij pane name with its own path unless the title is set here.
if ($Title) { $Host.UI.RawUI.WindowTitle = $Title }

# The plugin rewrites the whole log each time. Line 1 is "::cc-base::N": the number
# of lines trimmed off the front. Position is tracked as an absolute line number.
$Done = '::cc-done::'
$Base = '::cc-base::'
$printed = 0
$lastChange = Get-Date
$tick = 0

# The viewer removes its own log as it exits, so a log outlives neither its
# pane nor a Claude that crashed while the pane was open.
function Exit-Viewer {
  Remove-Item -LiteralPath $LogPath, "$LogPath.tmp" -Force -ErrorAction SilentlyContinue
  exit 0
}

function Stop-Viewer([string]$why) {
  Write-Host ''
  Write-Host "($why, closing in $Linger s)" -ForegroundColor DarkGray
  Start-Sleep -Seconds $Linger
  Exit-Viewer
}

while ($true) {
  if (Test-Path -LiteralPath $LogPath) {
    $lines = @(Get-Content -LiteralPath $LogPath -Encoding utf8 -ErrorAction SilentlyContinue)
    if ($lines.Count -gt 0 -and $lines[0].StartsWith($Base)) {
      $offset = [int]$lines[0].Substring($Base.Length)
      $total = $offset + $lines.Count - 1
      if ($total -lt $printed) { Clear-Host; $printed = 0 }
      if ($total -gt $printed) {
        $lastChange = Get-Date
        for ($abs = [Math]::Max($printed, $offset); $abs -lt $total; $abs++) {
          $line = $lines[$abs - $offset + 1]
          if ($line -eq $Done) { Stop-Viewer 'done' }
          if ($line.StartsWith('>')) { Write-Host $line -ForegroundColor Cyan }
          elseif ($line.StartsWith('!')) { Write-Host $line -ForegroundColor Red }
          elseif ($line.StartsWith('==')) { Write-Host $line -ForegroundColor Yellow }
          else { Write-Host $line }
        }
        $printed = $total
      }
    }
  }
  $tick++
  if ($ParentPid -and ($tick % 10 -eq 0) -and -not (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue)) {
    Stop-Viewer 'Claude exited'
  }
  if (((Get-Date) - $lastChange).TotalMinutes -gt $IdleTimeoutMinutes) { Exit-Viewer }
  Start-Sleep -Milliseconds 400
}
