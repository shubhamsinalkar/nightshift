# Runs the shift and records short demo clips without anyone at the laptop.
#
#   npm.cmd run record-demo               5-second test recording, starts no shift
#   npm.cmd run record-demo -- -Hours 6   real shift, records and joins the clips
#
# Needs ffmpeg on PATH. It records the WHOLE screen, so close private windows.
# Once, in the middle of a Fixer (Tirion) call, it kills the shift process; the
# supervisor restarts it. That repeats one Fixer call.
param(
  # 0 (the default) starts no shift: only an explicit -Hours does.
  [double]$Hours = 0,
  [switch]$Fresh
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) {
  throw 'ffmpeg is not installed. Run: winget install Gyan.FFmpeg  (then open a new terminal)'
}

# Relative paths only: the folder name of this repo may contain spaces.
$out = 'demo/' + (Get-Date -Format 'yyyyMMdd-HHmmss')
New-Item -ItemType Directory -Force -Path $out | Out-Null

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

  $shift = Read-Json 'state/shift.json'
  $date = ([datetime]$shift.startedAt).ToLocalTime().ToString('yyyy-MM-dd')
  Start-Process notepad.exe -ArgumentList "`"$root\runs\$date\morning-report.md`""
  Start-Sleep -Seconds 5
  Save-Clip '3-report' 25

  $pages = @(
    'https://github.com/shubhamsinalkar/expr-eval/pulls',
    'https://sonarcloud.io/summary/overall?id=shubhamsinalkar_expr-eval'
  )
  $n = 4
  foreach ($page in $pages) {
    Start-Process $page
    Start-Sleep -Seconds 10
    Save-Clip "$n-page" 10
    $n++
  }

  Get-ChildItem "$out/*.mp4" | Sort-Object Name | ForEach-Object { "file '$($_.Name)'" } |
    Set-Content "$out/clips.txt" -Encoding ascii
  & ffmpeg -y -loglevel error -f concat -safe 0 -i "$out/clips.txt" -c copy "$out/demo.mp4"
  if ($LASTEXITCODE -ne 0) { throw "Joining the clips failed; they are still in $out." }

  Write-Host "Demo video: $out/demo.mp4"
  if (-not $restarted) { Write-Warning 'No fix ran long enough, so there is no stop-and-restart clip.' }
} finally {
  [void][Cobbler.Power]::SetThreadExecutionState([uint32]2147483648)
}
