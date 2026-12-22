# Runs the shift and records short demo clips without anyone at the laptop.
#
#   npm.cmd run record-demo               5-second test recording, starts no shift
#   npm.cmd run record-demo -- -Hours 6   real shift, records and joins the clips
#   npm.cmd run record-demo -- -Finish demo/<folder>
#                                         re-records only the ending, starts no shift
#
# Needs ffmpeg on PATH. It records the WHOLE screen, so close private windows.
# Once, in the middle of a Fixer (Tirion) call, it kills the shift process; the
# supervisor restarts it. That repeats one Fixer call.
param(
  # 0 (the default) starts no shift: only an explicit -Hours does.
  [double]$Hours = 0,
  [switch]$Fresh,
  # An existing recording folder whose report and web page clips to record again.
  [string]$Finish = ''
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) {
  throw 'ffmpeg is not installed. Run: winget install Gyan.FFmpeg  (then open a new terminal)'
}

# Relative paths only: the folder name of this repo may contain spaces.
if ($Finish) {
  $out = $Finish.TrimEnd('/', '\')
  if (-not (Test-Path "$out/2-restart.mp4")) { throw "$out holds no recording to finish." }
} else {
  $out = 'demo/' + (Get-Date -Format 'yyyyMMdd-HHmmss')
  New-Item -ItemType Directory -Force -Path $out | Out-Null
}

$pages = @(
  'https://github.com/shubhamsinalkar/expr-eval/pulls',
  'https://sonarcloud.io/dashboard?id=shubhamsinalkar_expr-eval&pullRequest=3'
)

function Start-Clip([string]$name, [int]$seconds) {
  $ffArgs = "-y -loglevel error -f gdigrab -framerate 10 -t $seconds -i desktop " +
    "-vf scale=1920:-2,format=yuv420p -c:v libx264 -preset veryfast $out/$name.mp4"
  Start-Process ffmpeg -ArgumentList $ffArgs -WorkingDirectory $root -WindowStyle Hidden -PassThru
}

function Save-Clip([string]$name, [int]$seconds) {
  (Start-Clip $name $seconds).WaitForExit()
  if (-not (Test-Path "$out/$name.mp4")) { throw "Recording $name failed. Is the screen unlocked?" }
}

function Read-Json([string]$file) {
  # A file that is missing or being written reads as nothing.
  try { Get-Content $file -Raw -ErrorAction Stop | ConvertFrom-Json } catch { $null }
}

function Open-Terminal([string]$command) {
  Start-Process powershell -ArgumentList '-NoExit', '-NoProfile', '-Command', $command -WorkingDirectory $root
}

# Records the morning report and the web pages, then joins every clip.
function Save-Ending([string]$reportName, [int]$reportSeconds) {
  $shift = Read-Json 'state/shift.json'
  $date = ([datetime]$shift.startedAt).ToLocalTime().ToString('yyyy-MM-dd')
  # Chrome shows a .txt file in its new window; Notepad can stay minimised.
  Get-Content "runs/$date/morning-report.md" -Raw -Encoding utf8 | Set-Content "$out/morning-report.txt" -Encoding utf8
  $report = ([uri](Resolve-Path "$out/morning-report.txt").ProviderPath).AbsoluteUri
  # Minimising everything first puts the window opened next on top.
  $desktop = New-Object -ComObject Shell.Application
  $desktop.MinimizeAll()
  Start-Sleep -Seconds 2
  Start-Process chrome.exe -ArgumentList '--new-window', '--start-maximized', $report
  Start-Sleep -Seconds 5
  Save-Clip $reportName $reportSeconds

  $n = 4
  foreach ($page in $pages) {
    $desktop.MinimizeAll()
    Start-Sleep -Seconds 2
    # A new window shows none of the other tabs.
    Start-Process chrome.exe -ArgumentList '--new-window', '--start-maximized', $page
    Start-Sleep -Seconds 10
    Save-Clip "$n-page" 10
    $n++
  }

  Get-ChildItem "$out/*.mp4" | Where-Object Name -ne 'demo.mp4' | Sort-Object Name |
    ForEach-Object { "file '$($_.Name)'" } | Set-Content "$out/clips.txt" -Encoding ascii
  & ffmpeg -y -loglevel error -f concat -safe 0 -i "$out/clips.txt" -c copy "$out/demo.mp4"
  if ($LASTEXITCODE -ne 0) { throw "Joining the clips failed; they are still in $out." }
  Write-Host "Demo video: $out/demo.mp4"
}

if ($Finish) {
  $ProgressPreference = 'SilentlyContinue'
  foreach ($page in $pages) {
    try { Invoke-WebRequest $page -UseBasicParsing -TimeoutSec 20 | Out-Null }
    catch { throw "Cannot load $page. Check Wi-Fi. Nothing was recorded." }
  }
  # Keep the first recording of each clip.
  if (-not (Test-Path "$out/old")) {
    New-Item -ItemType Directory -Path "$out/old" | Out-Null
    Copy-Item "$out/*.mp4" "$out/old"
  }
  # 15 s keeps the video under 3 minutes with room for one more clip.
  # The name sorts it after 3-report, the final dashboard.
  Save-Ending '3-summary' 15
  return
}

if ($Hours -le 0) {
  Save-Clip 'test' 5
  Write-Host "Test recording saved: $out/test.mp4"
  return
}

$before = Read-Json 'state/shift.json'
if ($before -and -not $before.endedAt -and ([datetime]$before.endsAt).ToUniversalTime() -gt [datetime]::UtcNow) {
  throw 'A shift is already in progress. Let it end first.'
}

# Keep the system and display awake while this script runs.
Add-Type -Namespace Cobbler -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags);'
[void][Cobbler.Power]::SetThreadExecutionState([uint32]2147483651)

try {
  $exitFile = "$out/shift-exit.txt"
  $shiftCommand = "npm.cmd run shift -- --hours $Hours"
  if ($Fresh) { $shiftCommand += ' --fresh' }
  Open-Terminal "$shiftCommand; Set-Content $exitFile `$LASTEXITCODE"
  Open-Terminal 'npm.cmd run dashboard'
  Write-Host 'Put the shift and dashboard windows side by side, then leave. Do not lock the screen.'

  Write-Host 'Waiting for the shift to start (preflight runs first)...'
  while ($true) {
    if (Test-Path $exitFile) { throw 'The shift stopped before it started. Read its window.' }
    $shift = Read-Json 'state/shift.json'
    if ($shift -and $shift.runId -ne $before.runId) { break }
    Start-Sleep -Seconds 2
  }
  Save-Clip '1-start' 30

  $restarted = $false
  while (-not (Test-Path $exitFile)) {
    Start-Sleep -Seconds 2
    if ($restarted -or -not (Test-Path 'state/fixer.pid.json')) { continue }
    $recording = Start-Clip '2-restart' 75
    Start-Sleep -Seconds 10
    $fixer = Read-Json 'state/fixer.pid.json'
    if ($fixer) {
      Write-Host "Stopping the shift process $($fixer.ownerPid) in the middle of a fix."
      Stop-Process -Id $fixer.ownerPid -Force
      $restarted = $true
      $recording.WaitForExit()
    } else {
      # The fix ended too soon: drop this take and wait for the next one.
      Stop-Process -Id $recording.Id -Force
      $recording.WaitForExit()
      Remove-Item "$out/2-restart.mp4" -ErrorAction SilentlyContinue
    }
  }

  Save-Ending '3-report' 25
  if (-not $restarted) { Write-Warning 'No fix ran long enough, so there is no stop-and-restart clip.' }
} finally {
  [void][Cobbler.Power]::SetThreadExecutionState([uint32]2147483648)
}
