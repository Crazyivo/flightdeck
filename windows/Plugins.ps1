# Run from the extracted release. No downloads, elevation or config edits.
#Requires -Version 5.1
param([Parameter(Mandatory)][ValidateSet('Install','Uninstall')][string]$Action)
$ErrorActionPreference = 'Stop'
$source = Join-Path $PSScriptRoot 'plugins'
$names = 'accelerator','autopilot','swarm','mission-control','token-meter','cortex','injector','vector','mirofish'
# The new marker records every shipped hash for unattended updates.
$marker = '.opencode-plugin-pack'
$release = Get-Content -Raw -LiteralPath (Join-Path $source 'token-meter\versions.json') | ConvertFrom-Json
$version = $release.version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid pack version' }
$config = if ($env:XDG_CONFIG_HOME) { $env:XDG_CONFIG_HOME } else { Join-Path $env:USERPROFILE '.config' }
if ($config -notmatch '^[A-Za-z]:[\\/]') { throw 'Expected a local, absolute configuration path.' }
$root = [IO.Path]::GetFullPath((Join-Path $config 'opencode\plugins'))
Write-Host "FlightDeck for OpenCode | $Action | $root"

function Check-Path($path) {
    $item = Get-Item -LiteralPath $path -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Link detected: $path" }
}
function File-Map($dir) {
    Check-Path $dir
    $files = @{}
    foreach ($item in Get-ChildItem -LiteralPath $dir -Force) {
        Check-Path $item.FullName
        if ($item.PSIsContainer) {
            if ($item.Name -ne 'gui') { throw "Unexpected directory: $($item.FullName)" }
            foreach ($file in Get-ChildItem -LiteralPath $item.FullName -Force) {
                Check-Path $file.FullName
                if ($file.PSIsContainer) { throw "Unexpected directory: $($file.FullName)" }
                $files['gui\' + $file.Name] = (Get-FileHash -LiteralPath $file.FullName).Hash
            }
        } else {
            $files[$item.Name] = (Get-FileHash -LiteralPath $item.FullName).Hash
        }
    }
    return $files
}

# Preflight the entire pack before touching the profile. Never adopt an existing install.
$pending = @()
$removal = @{}
$verified = @{}
foreach ($path in @($source, $config, (Join-Path $config 'opencode'), $root)) {
    if (Test-Path -LiteralPath $path) { Check-Path $path }
}
if (Test-Path -LiteralPath (Join-Path $config 'opencode\.flightdeck.lock')) { throw 'FlightDeck update pending. Wait for it to finish.' }
foreach ($name in $names) {
    $src = Join-Path $source $name
    $dest = Join-Path $root $name
    $expected = File-Map $src
    $manifest = if ($name -in 'mission-control','token-meter') { 'plugin.toml' } else { 'gui\plugin.toml' }
    if (!$expected[$manifest] -or $expected.ContainsKey($marker)) { throw "Invalid package: $src" }
    if ($Action -eq 'Install') {
        $indexFiles = $release.files.$name
        $count = $expected.Count
        if ($name -eq 'token-meter') { $count-- }
        if (!$indexFiles -or @($indexFiles.PSObject.Properties).Count -ne $count) { throw "Incomplete package: $name" }
        foreach ($file in $expected.Keys) {
            if ($name -eq 'token-meter' -and $file -eq 'versions.json') { continue }
            if ($indexFiles.PSObject.Properties[$file].Value -ne $expected[$file]) { throw "Changed package file: $name\$file" }
        }
        $verified[$name] = $expected
    }
    if (!(Test-Path -LiteralPath $dest)) {
        if ($Action -eq 'Install') { $pending += $name }
        continue
    }
    # These plugins were also distributed independently. Never claim or
    # remove their standalone copies, including a local MiroFish backend path.
    Check-Path $dest
    if ($name -in 'vector','mirofish' -and !(Test-Path -LiteralPath (Join-Path $dest $marker))) {
        Write-Host "Skipped $name (unmanaged copy left intact): $dest"
        continue
    }
    $installed = File-Map $dest
    if (!$installed[$marker]) { throw "Existing or modified plugin left intact: $dest" }
    $raw = Get-Content -Raw -LiteralPath (Join-Path $dest $marker)
    if (!$raw.StartsWith('{')) { throw "Previous installation left intact: $dest" }
    $index = $raw | ConvertFrom-Json
    if ($index.id -ne $name -or $index.pack -notmatch '^\d+\.\d+\.\d+$') { throw "Invalid installation left intact: $dest" }
    if ($Action -eq 'Uninstall' -and [version]$index.pack -gt [version]$version) {
        # The original uninstaller also works after a verified automatic upgrade.
        $expected = @{}
        foreach ($file in $installed.Keys) {
            if ($file -ne $marker) { $expected[$file] = $index.files.PSObject.Properties[$file].Value }
        }
    } elseif ($index.pack -ne $version) { throw "Existing version left intact: $dest" }
    if ($installed.Count -ne ($expected.Count + 1) -or @($index.files.PSObject.Properties).Count -ne $expected.Count) {
        throw "Existing or modified plugin left intact: $dest"
    }
    foreach ($file in $expected.Keys) {
        if ($expected[$file] -ne $installed[$file] -or $expected[$file] -ne $index.files.PSObject.Properties[$file].Value) { throw "Modified file left intact: $dest\$file" }
    }
    if ($Action -eq 'Uninstall') { $pending += $name; $removal[$name] = $expected }
}

if ($Action -eq 'Install' -and $pending.Count) {
    [void][IO.Directory]::CreateDirectory($root)
    $stage = Join-Path (Split-Path $root) ('pack-' + [guid]::NewGuid().ToString('N'))
    [void][IO.Directory]::CreateDirectory($stage)
    try {
        foreach ($name in $pending) {
            $dir = Join-Path $stage $name
            $src = Join-Path $source $name
            $files = $verified[$name]
            foreach ($file in $files.Keys) {
                $target = Join-Path $dir $file
                [void][IO.Directory]::CreateDirectory((Split-Path $target))
                [IO.File]::Copy((Join-Path $src $file), $target)
                if ((Get-FileHash -LiteralPath $target).Hash -ne $files[$file]) { throw "Copy failed: $file" }
            }
            $index = @{ id = $name; pack = $version; files = $files } | ConvertTo-Json -Compress
            [IO.File]::WriteAllText((Join-Path $dir $marker), $index)
        }
        foreach ($name in $pending) {
            [IO.Directory]::Move((Join-Path $stage $name), (Join-Path $root $name))
            Write-Host "Installed $name"
        }
    } finally {
        Remove-Item -LiteralPath $stage -Recurse -Force
    }
} elseif ($Action -eq 'Uninstall') {
    foreach ($name in $pending) {
        $dir = Join-Path $root $name
        $files = $removal[$name]
        foreach ($file in $files.Keys) {
            $path = Join-Path $dir $file
            Check-Path $path
            if ((Get-FileHash -LiteralPath $path).Hash -ne $files[$file]) { throw "Modified: $path" }
            [IO.File]::Delete($path)
        }
        if ($files['gui\plugin.toml']) { [IO.Directory]::Delete((Join-Path $dir 'gui')) }
        [IO.File]::Delete((Join-Path $dir $marker))
        [IO.Directory]::Delete($dir)
        Write-Host "Removed $name"
    }
}
if (!$pending.Count) { Write-Host 'No changes required.' }
if ($Action -eq 'Install') { Write-Host 'Open OpenCode, review the plugin permissions and enable the plugins.' }
