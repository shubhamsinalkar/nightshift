# Records the "Tirion built this" clip: Tirion's session (VS Code) on the left half of
# the screen, a terminal showing `git log --oneline` on the right half.
#
#   npm.cmd run record-tirion
param(
  [int]$Seconds = 25,
  [string]$Dir = 'demo/20261222-221346'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) { throw 'ffmpeg is not installed.' }
if (-not (Test-Path $Dir)) { throw "$Dir does not exist." }

Add-Type -AssemblyName System.Windows.Forms
Add-Type -Namespace Cobbler -Name Win -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr h, int cmd);
[DllImport("user32.dll")] public static extern bool SetWindowPos(System.IntPtr h, System.IntPtr after, int x, int y, int w, int ht, uint flags);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr h);
'@

function Move-Window([System.IntPtr]$handle, [int]$x, [int]$y, [int]$w, [int]$h) {
  [void][Cobbler.Win]::ShowWindow($handle, 9)   # restore, in case it is maximised
  [void][Cobbler.Win]::SetWindowPos($handle, [System.IntPtr]::Zero, $x, $y, $w, $h, 0x0040)
}

$screen = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$half = [int]($screen.Width / 2)

# Tirion's session lives in the VS Code window.
$code = Get-Process Code -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $code) { throw 'No VS Code window found: Tirion is not open there.' }

$title = 'cobbler-git-log'
$command = "`$Host.UI.RawUI.WindowTitle = '$title'; Set-Location '$root'; Clear-Host; git --no-pager log --oneline"
Start-Process powershell -ArgumentList '-NoExit', '-NoProfile', '-Command', $command | Out-Null

$term = $null
for ($i = 0; $i -lt 20 -and -not $term; $i++) {
  Start-Sleep -Milliseconds 500
  $term = Get-Process | Where-Object { $_.MainWindowTitle -eq $title } | Select-Object -First 1
}
if (-not $term) { throw 'The git log window did not open.' }

Move-Window $code.MainWindowHandle $screen.X $screen.Y $half $screen.Height
Move-Window $term.MainWindowHandle ($screen.X + $half) $screen.Y $half $screen.Height
# Hide VS Code's side bar (Ctrl+B): Tirion's pane gets the room, and the file list stays off screen.
[void][Cobbler.Win]::SetForegroundWindow($code.MainWindowHandle)
Start-Sleep -Milliseconds 500
[System.Windows.Forms.SendKeys]::SendWait('^b')
[void][Cobbler.Win]::SetForegroundWindow($term.MainWindowHandle)
Start-Sleep -Seconds 3

ffmpeg -y -loglevel error -f gdigrab -framerate 10 -t $Seconds -i desktop -vf 'scale=1920:-2,format=yuv420p' -c:v libx264 -preset veryfast "$Dir/0-tirion.mp4"
$recorded = $LASTEXITCODE

# Show the side bar again.
[void][Cobbler.Win]::SetForegroundWindow($code.MainWindowHandle)
Start-Sleep -Milliseconds 500
[System.Windows.Forms.SendKeys]::SendWait('^b')
if ($recorded -ne 0) { throw 'Recording failed.' }
ffmpeg -y -loglevel error -sseof -2 -i "$Dir/0-tirion.mp4" -frames:v 1 -vf scale=1280:-2 "$Dir/frames/new-0-tirion.png"
Write-Host "Saved $Dir/0-tirion.mp4"
