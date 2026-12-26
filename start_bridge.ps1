param(
    [int]$Port = 18923,
    [switch]$Background,
    [switch]$InitOnly,
    [switch]$Stop,
    [switch]$Status,
    [switch]$VerboseLogs
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$ServerScript = Join-Path $Root "server\bridge_server.py"
$PidFile = Join-Path $Root ".bridge_server.pid"
$LogOut = Join-Path $Root "bridge_server.log"
$LogErr = Join-Path $Root "bridge_server.err.log"
$MaxLogBytes = 2MB

function Test-BridgeHealth([int]$TargetPort) {
    try {
        $res = Invoke-RestMethod -Uri "http://127.0.0.1:$TargetPort/health" -Method Get -TimeoutSec 2 -ErrorAction Stop
        return ($null -ne $res -and $res.ok -eq $true -and $res.service -eq "gemini-web-bridge")
    } catch {
        return $false
    }
}

function Get-ListeningBridgePid([int]$TargetPort) {
    $conn = Get-NetTCPConnection -LocalAddress "127.0.0.1" -LocalPort $TargetPort -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($conn) { return [int]$conn.OwningProcess }
    return $null
}

function Rotate-LogIfNeeded([string]$LogPath) {
    if (Test-Path $LogPath) {
        $item = Get-Item $LogPath -ErrorAction SilentlyContinue
        if ($item -and $item.Length -gt $MaxLogBytes) {
            $bak = "$LogPath.1"
            Move-Item -Path $LogPath -Destination $bak -Force -ErrorAction SilentlyContinue
        }
    }
}

if ($Stop) {
    $listenPid = Get-ListeningBridgePid -TargetPort $Port
    if ($listenPid) {
        $proc = Get-Process -Id $listenPid -ErrorAction SilentlyContinue
        if ($proc -and $proc.ProcessName -match "^python") {
            Stop-Process -Id $listenPid -Force -ErrorAction SilentlyContinue
            Write-Host "[gemini-web-bridge] Stopped background server (PID=$listenPid) on port $Port."
        } else {
            Write-Warning "Port $Port is owned by non-Python process PID=$listenPid ($($proc.ProcessName)); refusing to kill."
        }
    } else {
        Write-Host "[gemini-web-bridge] No bridge server is listening on port $Port."
    }
    if (Test-Path $PidFile) { Remove-Item $PidFile -Force -ErrorAction SilentlyContinue }
    exit 0
}

if ($Status) {
    $healthy = Test-BridgeHealth -TargetPort $Port
    $listenPid = Get-ListeningBridgePid -TargetPort $Port
    Write-Host "[gemini-web-bridge] Port=$Port Healthy=$healthy ListeningPID=$listenPid"
    exit $(if ($healthy) { 0 } else { 1 })
}

if (-not (Get-Command python -ErrorAction SilentlyContinue)) {
    Write-Error "Python 3 not found on PATH."
    exit 1
}

if ($InitOnly) {
    & python $ServerScript --port $Port --init-only
    exit $LASTEXITCODE
}

$extraArg = if ($VerboseLogs) { " --verbose" } else { "" }

if ($Background) {
    & python $ServerScript --port $Port --init-only | Out-Null
    if (Test-BridgeHealth -TargetPort $Port) {
        $existingPid = Get-ListeningBridgePid -TargetPort $Port
        if ($existingPid) { Set-Content -Path $PidFile -Value "$existingPid" -Encoding ascii }
        Write-Host "[gemini-web-bridge] Already running and healthy (PID=$existingPid) on http://127.0.0.1:$Port"
        exit 0
    }

    Rotate-LogIfNeeded -LogPath $LogOut
    Rotate-LogIfNeeded -LogPath $LogErr

    # Use Win32_Process.Create via CIM so the background daemon detaches completely from
    # AI agent tool runners (no inherited stdout/stderr pipe hang and survives parent job cleanup).
    $pyExe = (Get-Command python -ErrorAction Stop).Source
    $cmdLine = "cmd.exe /d /s /c `"`"$pyExe`" `"$ServerScript`" --port $Port$extraArg 1>>`"$LogOut`" 2>>`"$LogErr`"`""
    $spawnedPid = $null
    try {
        $si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
        $cimRes = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
            CommandLine = $cmdLine
            CurrentDirectory = $Root
            ProcessStartupInformation = $si
        } -ErrorAction Stop
        if ($cimRes.ReturnValue -eq 0) {
            $spawnedPid = $cimRes.ProcessId
        }
    } catch {
        $spawnedPid = $null
    }

    if (-not $spawnedPid) {
        $proc = Start-Process -FilePath $pyExe `
            -ArgumentList "`"$ServerScript`" --port $Port$extraArg" `
            -WorkingDirectory $Root `
            -WindowStyle Hidden `
            -RedirectStandardOutput $LogOut `
            -RedirectStandardError $LogErr `
            -PassThru
        $spawnedPid = $proc.Id
    }

    for ($i = 0; $i -lt 20; $i++) {
        Start-Sleep -Milliseconds 200
        if (Test-BridgeHealth -TargetPort $Port) { break }
    }
    $listenPid = Get-ListeningBridgePid -TargetPort $Port
    $finalPid = if ($listenPid) { $listenPid } else { $spawnedPid }
    if ($finalPid) { Set-Content -Path $PidFile -Value "$finalPid" -Encoding ascii }
    Write-Host "[gemini-web-bridge] Started in background (PID=$finalPid) on http://127.0.0.1:$Port"
    Write-Host "[gemini-web-bridge] Logs: $LogOut / $LogErr"
    exit 0
}

if ($VerboseLogs) {
    & python $ServerScript --port $Port --verbose
} else {
    & python $ServerScript --port $Port
}
exit $LASTEXITCODE
