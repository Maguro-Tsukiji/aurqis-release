# Legacy helper; NOT for AURQIS2 stdio launch. Use start_local.py instead.
# .NET ProcessStartInfo pipe inheritance was not reliable under the desktop host.
# Never displays or writes decrypted credentials.
[CmdletBinding()]
param(
    [string]$BindingPath,
    [string]$StateDirectory,
    [string]$PythonPath,
    [string]$NotifyUrl = $env:AURQIS2_DOT_NOTIFY_URL
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Get-DotAbsolutePath {
    param([string]$Path, [bool]$Directory)
    if ([string]::IsNullOrWhiteSpace($Path) -or -not [IO.Path]::IsPathRooted($Path)) {
        throw 'An absolute local path is required.'
    }
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    if ($item.PSProvider.Name -ne 'FileSystem' -or $item.PSIsContainer -ne $Directory) {
        throw 'Incorrect local path type.'
    }
    return $item.FullName
}

function Assert-DotLocalState {
    param([string]$Binding, [string]$State)
    # State ownership is not authorization. It only prevents accidental remote/local mixing.
    $bindingObject = Get-Content -LiteralPath $Binding -Raw | ConvertFrom-Json
    if ($bindingObject.version -ne 1 -or [string]::IsNullOrWhiteSpace($bindingObject.sourceDeviceId)) {
        throw 'Invalid local binding.'
    }
    $legacy = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'aurqis2\adapters\dot')).TrimEnd('\')
    if ($State.TrimEnd('\') -ieq $legacy) { throw 'A dedicated local-mode state directory is required.' }
    $marker = Join-Path $State 'local-launch-owner.json'
    $owner = [ordered]@{ version = 1; bindingPath = $Binding; sourceDeviceId = $bindingObject.sourceDeviceId }
    if (Test-Path -LiteralPath $marker) {
        $saved = Get-Content -LiteralPath $marker -Raw | ConvertFrom-Json
        if ($saved.version -ne 1 -or $saved.bindingPath -cne $Binding -or $saved.sourceDeviceId -cne $bindingObject.sourceDeviceId) {
            throw 'Local state ownership differs; review configuration instead of reusing it.'
        }
    } else {
        if (Test-Path -LiteralPath (Join-Path $State 'state.json')) {
            throw 'Unmarked existing adapter state cannot be adopted automatically.'
        }
        # CreateNew prevents concurrent launchers from overwriting an owner's marker.
        $bytes = [Text.Encoding]::UTF8.GetBytes(($owner | ConvertTo-Json -Compress))
        $stream = [IO.File]::Open($marker, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::Read)
        try { $stream.Write($bytes, 0, $bytes.Length); $stream.Flush($true) } finally { $stream.Dispose() }
    }
}

function New-DotAdapterStartInfo {
    param([string]$Python, [string]$Main, [string]$Binding, [string]$State, [string]$HostToken, [string]$NotifyUrl = $env:AURQIS2_DOT_NOTIFY_URL)
    if ([string]::IsNullOrWhiteSpace($HostToken) -or $HostToken.Contains("`r") -or $HostToken.Contains("`n")) {
        throw 'Invalid notification credential.'
    }
    if ([string]::IsNullOrWhiteSpace($NotifyUrl) -or $NotifyUrl.Contains("`r") -or $NotifyUrl.Contains("`n")) {
        throw 'AURQIS2_DOT_NOTIFY_URL is required.'
    }
    foreach ($path in @($Python, $Main, $Binding, $State)) {
        if ([string]::IsNullOrWhiteSpace($path) -or $path.Contains('"') -or $path.Contains("`r") -or $path.Contains("`n")) {
            throw 'Invalid launcher path.'
        }
    }
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $Python
    $info.Arguments = '-B "' + $Main + '"'
    $info.WorkingDirectory = [IO.Path]::GetDirectoryName($Main)
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    # Inherit stdio from AURQIS2; stdout remains JSON-RPC, not launcher diagnostics.
    $info.RedirectStandardInput = $false
    $info.RedirectStandardOutput = $false
    $info.RedirectStandardError = $false
    foreach ($key in @($info.EnvironmentVariables.Keys)) {
        if ($key -like 'AURQIS2_DOT_*' -or $key -in @('DOT_MCP_TOKEN', 'DOT_HOST_TOKEN')) {
            $info.EnvironmentVariables.Remove($key)
        }
    }
    $info.EnvironmentVariables['AURQIS2_DOT_LOCAL_BINDING'] = $Binding
    $info.EnvironmentVariables['AURQIS2_DOT_STATE_DIR'] = $State
    $info.EnvironmentVariables['AURQIS2_DOT_NOTIFY_URL'] = $NotifyUrl
    $info.EnvironmentVariables['AURQIS2_DOT_NOTIFY_TOKEN'] = $HostToken
    return $info
}

function Start-DotLocalAdapter {
    param([string]$Binding, [string]$State, [string]$Python, [string]$NotifyUrl = $env:AURQIS2_DOT_NOTIFY_URL)
    if ($env:OS -ne 'Windows_NT') { throw 'This launcher requires Windows CurrentUser DPAPI.' }
    $bindingFull = Get-DotAbsolutePath $Binding $false
    $stateFull = Get-DotAbsolutePath $State $true
    if ([string]::IsNullOrWhiteSpace($Python)) {
        $Python = (Get-Command python.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    }
    $pythonFull = Get-DotAbsolutePath $Python $false
    if ([IO.Path]::GetExtension($pythonFull) -ine '.exe') { throw 'A Python executable is required.' }
    $main = Get-DotAbsolutePath (Join-Path $PSScriptRoot 'main.py') $false
    Assert-DotLocalState $bindingFull $stateFull
    $credentialsFile = Join-Path $env:LOCALAPPDATA 'aurqis2\adapters\dot-notifications\worker-credentials.dpapi.json'
    $secure = $null; $hostToken = $null; $info = $null; $process = $null
    try {
        $saved = Get-Content -LiteralPath $credentialsFile -Raw | ConvertFrom-Json
        # No MCP credential is decrypted or copied to the adapter.
        $secure = ConvertTo-SecureString -String $saved.DOT_HOST_TOKEN -ErrorAction Stop
        $hostToken = [Net.NetworkCredential]::new('', $secure).Password
        $info = New-DotAdapterStartInfo $pythonFull $main $bindingFull $stateFull $hostToken $NotifyUrl
        $process = [Diagnostics.Process]::new()
        $process.StartInfo = $info
        if (-not $process.Start()) { throw 'Adapter process did not start.' }
        # The OS has copied the child environment; remove our own references promptly.
        $info.EnvironmentVariables.Remove('AURQIS2_DOT_NOTIFY_TOKEN')
        $hostToken = $null; $saved = $null
        $secure.Dispose(); $secure = $null
        $process.WaitForExit()
        return $process.ExitCode
    } finally {
        if ($null -ne $info) { $info.EnvironmentVariables.Remove('AURQIS2_DOT_NOTIFY_TOKEN') }
        $hostToken = $null
        if ($null -ne $secure) { $secure.Dispose() }
        if ($null -ne $process) { $process.Dispose() }
    }
}

# Dot-sourcing only defines helpers for offline tests; it never decrypts or launches.
if ($MyInvocation.InvocationName -ne '.') {
    try { exit (Start-DotLocalAdapter $BindingPath $StateDirectory $PythonPath $NotifyUrl) }
    catch {
        [Console]::Error.WriteLine('Dot local launcher failed; review local binding, dedicated state and DPAPI access. No credential details are printed.')
        exit 1
    }
}
