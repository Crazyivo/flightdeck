#Requires -Version 5.1
# Exercise the installed helper in a disposable profile, offline. Simulate process
# presence in this script's scope only, without starting or stopping any clients.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$repo = Split-Path $PSScriptRoot
$version = (Get-Content -LiteralPath (Join-Path $repo 'package.json') -Raw | ConvertFrom-Json).version
$next = '{0}.{1}.{2}' -f ([version]$version).Major, ([version]$version).Minor, (([version]$version).Build + 1)
$source = Join-Path $repo "dist\flightdeck-$version-windows.zip"
$temp = Join-Path ([IO.Path]::GetTempPath()) ('flightdeck test ' + [guid]::NewGuid().ToString('N'))
$previous = $env:XDG_CONFIG_HOME
$env:XDG_CONFIG_HOME = Join-Path $temp 'profile'
$root = Join-Path $env:XDG_CONFIG_HOME 'opencode\plugins'
$pack = Join-Path $temp "flightdeck-$version-windows"
$installer = Join-Path $pack 'Plugins.ps1'
$helper = Join-Path $root 'token-meter\update.ps1'
$zip = Join-Path $temp 'new.zip'
$edit = Join-Path $root 'cortex\memory.js'
$simulation = @{ calls = 0; restart = 0; change = 0 }
function Get-Process($Name, $ErrorAction) {
    $simulation.calls++
    if ($simulation.calls -eq $simulation.restart) { return 'opencode-desktop' }
    if ($simulation.calls -eq $simulation.change) { [IO.File]::AppendAllText($edit, 'edit') }
}
function Start-Sleep($Seconds) { throw 'OpenCode is still running' }
function Expect-Refusal($pattern, $digest) {
    $simulation.calls = 0
    try { & $helper $zip $digest $next } catch {
        if ($_.Exception.Message -notmatch $pattern) { throw }
        if (Test-Path -LiteralPath (Join-Path (Split-Path $root) '.flightdeck.lock')) { throw 'Lock leaked' }
        return
    }
    throw "Expected refusal: $pattern"
}
try {
    [IO.Compression.ZipFile]::ExtractToDirectory($source, $temp)
    $fixture = Join-Path $temp 'next'
    [void][IO.Directory]::CreateDirectory($fixture)
    $folder = Join-Path $fixture "flightdeck-$next-windows"
    Copy-Item -LiteralPath $pack -Destination $folder -Recurse
    $path = Join-Path $folder 'plugins\token-meter\updates.js'
    [IO.File]::WriteAllText($path, [IO.File]::ReadAllText($path).Replace($version, $next))
    $manifest = Join-Path $folder 'plugins\token-meter\versions.json'
    $versions = [IO.File]::ReadAllText($manifest) | ConvertFrom-Json
    $versions.version = $next
    $versions.files.'token-meter'.'updates.js' = (Get-FileHash -LiteralPath $path).Hash
    [IO.File]::WriteAllText($manifest, ($versions | ConvertTo-Json -Depth 5))
    [IO.Compression.ZipFile]::CreateFromDirectory($fixture, $zip)
    $hash = (Get-FileHash -LiteralPath $zip).Hash
    & $installer Install
    $other = Join-Path (Split-Path $root) 'opencode.jsonc'
    [IO.File]::WriteAllText($other, '{}')
    Expect-Refusal 'Archive changed' ('0' * 64)
    $incomplete = Join-Path $temp 'missing.zip'
    [IO.File]::Delete((Join-Path $folder 'plugins\cortex\memory.js'))
    [IO.Compression.ZipFile]::CreateFromDirectory($fixture, $incomplete)
    $zip = $incomplete
    Expect-Refusal 'Incomplete file list' (Get-FileHash -LiteralPath $zip).Hash
    $zip = Join-Path $temp 'new.zip'
    $simulation.restart = 1
    Expect-Refusal 'still running' $hash
    $simulation.restart = 5
    Expect-Refusal 'restarted' $hash
    & $installer Install # validates every file after the rollback
    $simulation.restart = 0
    foreach ($at in 1,3) {
        $simulation.change = $at
        Expect-Refusal 'Changed file' $hash
        $simulation.change = 0
        Expect-Refusal 'Changed file' $hash
        if (![IO.File]::ReadAllText($edit).EndsWith('edit')) { throw 'User edit lost' }
        [IO.File]::Copy((Join-Path $pack 'plugins\cortex\memory.js'), $edit, $true)
    }
    node (Join-Path $PSScriptRoot 'queued.mjs') $root $zip $manifest
    if ($LASTEXITCODE -ne 0) { throw 'Failed to queue the offline release' }
    $queued = [IO.File]::ReadAllText((Join-Path $temp 'queue.json')) | ConvertFrom-Json
    $child = [Diagnostics.Process]::GetProcessById($queued.pid)
    $lockFile = Join-Path (Split-Path $root) '.flightdeck.lock'
    try {
        if ($child.HasExited -or !(Test-Path -LiteralPath $lockFile)) { throw 'Updater did not survive the host' }
        try { & $installer Uninstall; throw 'Missing lock' } catch { if ($_.Exception.Message -notmatch 'update pending') { throw } }
    } finally { [IO.File]::WriteAllText((Join-Path $temp 'closed'), '') }
    if (!$child.WaitForExit(45000)) { throw 'Offline update timed out' }
    $diagnostic = Join-Path $temp 'fixture-error'
    if (Test-Path -LiteralPath $diagnostic) { throw [IO.File]::ReadAllText($diagnostic) }
    if ((Test-Path -LiteralPath $queued.stage) -or (Test-Path -LiteralPath $lockFile)) { throw 'Incomplete cleanup' }
    if (@(Get-ChildItem -LiteralPath $root -Directory).Count -ne 9) { throw 'Incomplete plugin set' }
    foreach ($dir in Get-ChildItem -LiteralPath $root -Directory) {
        $index = Get-Content -LiteralPath (Join-Path $dir.FullName '.opencode-plugin-pack') -Raw | ConvertFrom-Json
        if ($index.pack -ne $next) { throw 'Incomplete upgrade' }
    }
    Write-Host 'PASS: installed RPC, one download, queue outlives host, lock and cleanup'
    & $installer Uninstall
    if (@(Get-ChildItem -LiteralPath $root -Force).Count -ne 0) { throw 'Uninstall failed after upgrade' }
    node (Join-Path $PSScriptRoot 'host-update.mjs') $pack $zip $manifest
    if ($LASTEXITCODE -ne 0) { throw 'Standalone OpenCode update failed' }
    foreach ($id in 'vector','mirofish') {
        $standalone = Join-Path $root $id
        [void][IO.Directory]::CreateDirectory($standalone)
        [IO.File]::WriteAllText((Join-Path $standalone 'local.txt'), 'kept')
    }
    & $installer Install
    & $helper $zip $hash $next
    & $installer Uninstall
    foreach ($id in 'vector','mirofish') {
        if ([IO.File]::ReadAllText((Join-Path $root "$id\local.txt")) -ne 'kept') { throw 'Standalone plugin changed' }
    }
    if ([IO.File]::ReadAllText($other) -ne '{}') { throw 'Profile configuration changed' }
    Write-Host 'PASS: automatic upgrade, checksum, busy and restarted clients, rollback, changed files before and during wait, standalone copies, original uninstaller'
} finally {
    $env:XDG_CONFIG_HOME = $previous
    if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Recurse -Force }
}
