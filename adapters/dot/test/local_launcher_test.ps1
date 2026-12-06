# Offline construction tests only. No DPAPI read, child launch, network or real token.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\start-local.ps1')
function Assert-True([bool]$Value, [string]$Message) { if (-not $Value) { throw $Message } }
function Assert-Throws([scriptblock]$Action) { $threw=$false; try { & $Action } catch { $threw=$true }; Assert-True $threw 'Expected rejection' }
$temp = Join-Path ([IO.Path]::GetTempPath()) ('dot-launch-test-' + [Guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($temp)
$oldRelay = $env:AURQIS2_DOT_RELAY_URL
$oldMcp = $env:DOT_MCP_TOKEN
$oldNotifyUrl = $env:AURQIS2_DOT_NOTIFY_URL
try {
    $env:AURQIS2_DOT_RELAY_URL = 'https://legacy.invalid'
    $env:DOT_MCP_TOKEN = 'dummy-mcp-not-for-child'
    $env:AURQIS2_DOT_NOTIFY_URL = 'https://your-relay.example'
    $mainPath = Join-Path (Split-Path -Parent $PSScriptRoot) 'main.py'
    $info = New-DotAdapterStartInfo 'C:\Python\python.exe' $mainPath 'C:\private\binding.json' 'C:\private\local-state' 'dummy-host-not-a-credential'
    Assert-True ($info.EnvironmentVariables['AURQIS2_DOT_NOTIFY_TOKEN'] -ceq 'dummy-host-not-a-credential') 'Host token missing'
    Assert-True (-not $info.EnvironmentVariables.ContainsKey('DOT_MCP_TOKEN')) 'MCP key inherited'
    Assert-True (-not $info.EnvironmentVariables.ContainsKey('AURQIS2_DOT_RELAY_URL')) 'Remote mode inherited'
    Assert-True ($info.EnvironmentVariables['AURQIS2_DOT_NOTIFY_URL'] -ceq 'https://your-relay.example') 'Notify URL not forwarded'
    Assert-True (-not $info.Arguments.Contains('dummy-host')) 'Token in process arguments'
    Assert-True (-not $info.UseShellExecute -and $info.CreateNoWindow) 'Unsafe process start mode'
    Assert-True (-not $info.RedirectStandardInput -and -not $info.RedirectStandardOutput) 'Stdio not preserved'
    Assert-True ($env:DOT_MCP_TOKEN -ceq 'dummy-mcp-not-for-child') 'Parent environment changed'
    Assert-Throws { New-DotAdapterStartInfo 'x' 'y' 'z' 'w' "bad`nvalue" }
    Assert-Throws { New-DotAdapterStartInfo 'x' 'bad"path' 'z' 'w' 'dummy' }
    $binding = Join-Path $temp 'binding.json'; $state = Join-Path $temp 'state'
    [void][IO.Directory]::CreateDirectory($state)
    [IO.File]::WriteAllText($binding, '{"version":1,"sourceDeviceId":"test-device"}')
    Assert-DotLocalState $binding $state
    Assert-DotLocalState $binding $state
    Assert-True (Test-Path -LiteralPath (Join-Path $state 'local-launch-owner.json')) 'Ownership marker absent'
    [IO.File]::WriteAllText($binding, '{"version":1,"sourceDeviceId":"other-device"}')
    Assert-Throws { Assert-DotLocalState $binding $state }
    $oldState = Join-Path $temp 'old-state'; [void][IO.Directory]::CreateDirectory($oldState)
    [IO.File]::WriteAllText((Join-Path $oldState 'state.json'), '{}')
    Assert-Throws { Assert-DotLocalState $binding $oldState }
    Assert-Throws { Get-DotAbsolutePath 'relative' $false }
    'PASS: launcher environment, fixed URL, state ownership, rejection and stdio configuration'
} finally {
    $env:AURQIS2_DOT_RELAY_URL = $oldRelay
    $env:DOT_MCP_TOKEN = $oldMcp
    $env:AURQIS2_DOT_NOTIFY_URL = $oldNotifyUrl
    # Delete only our exact freshly generated test directory after containment verification.
    $full = [IO.Path]::GetFullPath($temp)
    $parent = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
    if ($full.StartsWith($parent, [StringComparison]::OrdinalIgnoreCase) -and [IO.Path]::GetFileName($full).StartsWith('dot-launch-test-')) {
        Remove-Item -LiteralPath $full -Recurse -Force
    }
}
