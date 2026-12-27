#Requires -Version 5.1
param([Parameter(Mandatory)][string]$Zip, [Parameter(Mandatory)][string]$Hash, [Parameter(Mandatory)][string]$Version)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$profileDir = Split-Path $root
$marker = '.opencode-plugin-pack'
$current = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'versions.json') -Raw | ConvertFrom-Json
$names = 'accelerator','autopilot','swarm','mission-control','token-meter','cortex','injector','vector','mirofish'
if ((Split-Path $PSScriptRoot -Leaf) -ne 'token-meter' -or (Split-Path $root -Leaf) -ne 'plugins' -or (Split-Path $profileDir -Leaf) -ne 'opencode') { throw 'Expected an installed copy' }
if ($Version -notmatch '^\d+\.\d+\.\d+$' -or [version]$Version -le [version]$current.version -or $Hash -notmatch '^[a-f0-9]{64}$') { throw 'Invalid release' }
function Plain($path) {
    if ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked path' }
}
function Inventory($folder) {
    Plain $folder
    $files = @{}
    foreach ($item in Get-ChildItem -LiteralPath $folder -Force) {
        Plain $item.FullName
        if ($item.PSIsContainer) {
            if ($item.Name -ne 'gui') { throw 'Unexpected folder' }
            foreach ($f in Get-ChildItem -LiteralPath $item.FullName -Force) {
                Plain $f.FullName
                if ($f.PSIsContainer) { throw 'Unexpected nested folder' }
                $files['gui\' + $f.Name] = (Get-FileHash -LiteralPath $f.FullName).Hash
            }
        } elseif ($item.Name -ne $marker) { $files[$item.Name] = (Get-FileHash -LiteralPath $item.FullName).Hash }
    }
    return $files
}
function Verify-Managed($name, $folder, $expectedVersion) {
    $files = Inventory $folder
    $index = Get-Content -LiteralPath (Join-Path $folder $marker) -Raw | ConvertFrom-Json
    if ($index.pack -ne $expectedVersion -or $index.id -ne $name -or @($index.files.PSObject.Properties).Count -ne $files.Count) { throw "Changed installation: $name" }
    foreach ($file in $files.Keys) {
        if ($files[$file] -ne $index.files.PSObject.Properties[$file].Value) { throw "Changed file: $name" }
    }
}
function Verify-Release($name, $files, $release) {
    $expected = $release.files.$name
    $count = $files.Count
    if ($name -eq 'token-meter') { $count-- }
    if (!$expected -or @($expected.PSObject.Properties).Count -ne $count) { throw "Incomplete file list: $name" }
    foreach ($file in $files.Keys) {
        if ($name -eq 'token-meter' -and $file -eq 'versions.json') { continue }
        if ($files[$file] -ne $expected.PSObject.Properties[$file].Value) { throw "Release file mismatch: $name" }
    }
}
function Busy { return @(Get-Process -Name 'opencode-desktop','opencode-cli','opencode' -ErrorAction SilentlyContinue).Count -gt 0 }
Plain $profileDir
Plain $root
Plain $Zip
$stage = Join-Path $profileDir ('flightdeck-' + [guid]::NewGuid().ToString('N'))
$old = Join-Path $stage 'old'
$new = Join-Path $stage 'new'
$lock = [IO.FileStream]::new((Join-Path $profileDir '.flightdeck.lock'), [IO.FileMode]::CreateNew, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None, 1, [IO.FileOptions]::DeleteOnClose)
$preserve = $false
$temp = Split-Path $Zip
$queued = (Split-Path $Zip -Leaf) -eq 'release.zip' -and (Split-Path $temp -Leaf) -like 'flightdeck-??????' -and
    [IO.Path]::GetFullPath((Split-Path $temp)).TrimEnd('\') -eq [IO.Path]::GetTempPath().TrimEnd('\')
try {
    if ((Split-Path $Zip -Leaf) -eq 'release.zip' -and !$queued) { throw 'Unexpected queue directory' }
    [void][IO.Directory]::CreateDirectory($old)
    [void][IO.Directory]::CreateDirectory($new)
    $managed = @()
    $original = @{}
    foreach ($name in $names) {
        $dir = Join-Path $root $name
        if (!(Test-Path -LiteralPath $dir)) { continue }
        Plain $dir
        if (!(Test-Path -LiteralPath (Join-Path $dir $marker))) { continue }
        Verify-Managed $name $dir $current.version
        $original[$name] = [IO.File]::ReadAllText((Join-Path $dir $marker))
        $managed += $name
    }
    if ('token-meter' -notin $managed) { throw 'Not a managed installation' }
    Add-Type -AssemblyName System.IO.Compression,System.IO.Compression.FileSystem
    $inputFile = [IO.File]::OpenRead($Zip)
    try {
        if ((Get-FileHash -InputStream $inputFile).Hash -ne $Hash) { throw 'Archive changed' }
        $inputFile.Position = 0
        $archive = [IO.Compression.ZipArchive]::new($inputFile, 'Read')
        $size = 0
        $prefix = "flightdeck-$Version-windows/"
        foreach ($entry in $archive.Entries) {
            $path = $entry.FullName.Replace('\','/')
            if (!$path.StartsWith($prefix)) { throw 'Invalid release root' }
            $path = $path.Substring($prefix.Length)
            if ($path -in 'Install.bat','Uninstall.bat','Plugins.ps1','README.txt') { continue }
            if ($path -cnotmatch '^plugins/([a-z-]+)/(?:gui/)?[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$') { throw 'Invalid file name' }
            $id = $Matches[1]
            if ($id -notin $names) { throw 'Unknown plugin' }
            if ($id -notin $managed) { continue }
            $size += $entry.Length
            if ($size -gt 32000000) { throw 'Excessive archive size' }
            $target = Join-Path $new $path.Substring(8)
            [void][IO.Directory]::CreateDirectory((Split-Path $target))
            [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $target, $false)
        }
    } finally { if ($archive) { $archive.Dispose() }; $inputFile.Dispose() }
    $next = Get-Content -Raw -LiteralPath (Join-Path $new 'token-meter\versions.json') | ConvertFrom-Json
    if ($next.version -ne $Version) { throw 'Version mismatch' }
    $indexes = @{}
    foreach ($name in $managed) {
        $dir = Join-Path $new $name
        $files = Inventory $dir
        Verify-Release $name $files $next
        $manifest = if ($files['gui\plugin.toml']) { 'gui\plugin.toml' } else { 'plugin.toml' }
        $toml = Get-Content -Raw -LiteralPath (Join-Path $dir $manifest)
        if ($next.plugins.$name -notmatch '^\d+\.\d+\.\d+$' -or ($name -ne 'mission-control' -and (!$files['package.json'] -or !$files['server.js']))) { throw 'Incomplete plugin' }
        if (!$toml.Contains('id = "' + $name + '"') -or !$toml.Contains('version = "' + $next.plugins.$name + '"') -or
            [version]$next.plugins.$name -lt [version]$current.plugins.$name -or !$files[$manifest.Replace('plugin.toml','init.ts')]) { throw 'Invalid plugin' }
        $index = @{ id = $name; pack = $Version; files = $files } | ConvertTo-Json -Compress
        [IO.File]::WriteAllText((Join-Path $dir $marker), $index)
        $indexes[$name] = $index
    }
    if ($queued) { [IO.File]::Open((Join-Path $temp 'ready'), [IO.FileMode]::CreateNew).Dispose() }
    $deadline = [DateTime]::UtcNow.AddHours(24)
    while (Busy) {
        if ([DateTime]::UtcNow -ge $deadline) { throw 'OpenCode is still running' }
        Start-Sleep -Seconds 5
    }
    Plain $profileDir
    Plain $root
    Plain $stage
    Plain $new
    Plain $old
    foreach ($name in $managed) {
        Verify-Managed $name (Join-Path $root $name) $current.version
        if ([IO.File]::ReadAllText((Join-Path $root "$name\$marker")) -ne $original[$name]) { throw 'Installed index changed' }
        $dir = Join-Path $new $name
        Verify-Managed $name $dir $Version
        if ([IO.File]::ReadAllText((Join-Path $dir $marker)) -ne $indexes[$name]) { throw 'Staged index changed' }
    }
    $swapped = @()
    try {
        foreach ($name in $managed) {
            if (Busy) { throw 'OpenCode restarted' }
            $dir = Join-Path $root $name
            [IO.Directory]::Move($dir, (Join-Path $old $name))
            $swapped = @($name) + $swapped
            [IO.Directory]::Move((Join-Path $new $name), $dir)
        }
        # Recheck the moved originals before discarding anything. An editor
        # could have saved between the last verification and the directory move.
        foreach ($name in $managed) {
            $dir = Join-Path $old $name
            Verify-Managed $name $dir $current.version
            if ([IO.File]::ReadAllText((Join-Path $dir $marker)) -ne $original[$name]) { throw 'Installed index changed' }
        }
        if (Busy) { throw 'OpenCode restarted' }
    } catch {
        $preserve = $true
        foreach ($name in $swapped) {
            $dir = Join-Path $root $name
            if (Test-Path -LiteralPath $dir) { [IO.Directory]::Move($dir, (Join-Path $new $name)) }
            [IO.Directory]::Move((Join-Path $old $name), $dir)
        }
        $preserve = $false
        throw
    }
} finally {
    $lock.Dispose()
    if (!$preserve -and (Test-Path -LiteralPath $stage)) { Remove-Item -LiteralPath $stage -Force -Recurse }
    if ($queued) {
        [IO.File]::Delete((Join-Path $temp 'ready'))
        [IO.File]::Delete($Zip)
        [IO.Directory]::Delete($temp)
    }
}
