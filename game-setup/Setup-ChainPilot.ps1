#requires -Version 7.5
[CmdletBinding()]
param(
    [string] $Games,
    [switch] $List,
    [switch] $Apply,
    [string] $PathsFile,
    [string] $ConfigDirectory,
    [string] $InstallDirectory = (Join-Path $env:LOCALAPPDATA 'Programs/ChainPilot-Managed'),
    [ValidateSet('China', 'Global')] [string] $WwRegion = 'China'
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$manifest = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'games.json') | ConvertFrom-Json -AsHashtable -DateKind String
$packages = $manifest.packages
$gameIds = @($packages.Keys | Where-Object { $_ -ne 'chainpilot' })
if ($List) {
    foreach ($id in $gameIds) {
        [pscustomobject]@{ id = $id; name = $packages[$id].name; recommendation = $packages[$id].recommendation }
    }
    return
}

$selected = @($Games -split '[,，]' | ForEach-Object { $_.Trim().ToLowerInvariant() } |
    Where-Object { $_ } | Select-Object -Unique)
if (!$selected.Count -or @($selected | Where-Object { $_ -notin $gameIds }).Count) {
    throw "Use -Games with one or more comma-separated IDs from: $($gameIds -join ', ')."
}

if (!$ConfigDirectory) {
    $ConfigDirectory = $env:CHAINPILOT_CONFIG_DIR
    if (!$ConfigDirectory) { $ConfigDirectory = Join-Path $env:APPDATA 'chainpilot' }
}
if (![IO.Path]::IsPathFullyQualified($ConfigDirectory) -or ![IO.Path]::IsPathFullyQualified($InstallDirectory)) {
    throw 'The configuration and installation directories must be absolute paths.'
}
$ConfigDirectory = [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($ConfigDirectory))
$InstallDirectory = [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($InstallDirectory))
$configPath = Join-Path $ConfigDirectory 'config.json'
$paths = @{}
if ($PathsFile) {
    $paths = Get-Content -Raw -LiteralPath $PathsFile | ConvertFrom-Json -AsHashtable -DateKind String
    if ($paths -isnot [System.Collections.IDictionary]) { throw 'PathsFile must be a JSON object.' }
    foreach ($key in $paths.Keys) {
        if (!$packages.Contains($key) -or $paths[$key] -isnot [string] -or ![IO.Path]::IsPathFullyQualified($paths[$key])) {
            throw "PathsFile entry '$key' requires a known ID and an absolute tool directory."
        }
    }
}

function Read-ChainConfig {
    if (!(Test-Path -LiteralPath $configPath)) { return [ordered]@{ steps = @() } }
    $config = Get-Content -Raw -LiteralPath $configPath | ConvertFrom-Json -AsHashtable -DateKind String
    if ($config -isnot [System.Collections.IDictionary] -or ($config.Contains('steps') -and $config.steps -isnot [array])) {
        throw 'Existing config.json is invalid. Repair it before applying changes.'
    }
    $existingIds = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach ($step in $config.steps) {
        if ($step -isnot [System.Collections.IDictionary] -or !$step.id -or !$step.name -or !$step.command -or
            !$existingIds.Add($step.id)) {
            throw 'Existing config.json has invalid or duplicate steps.'
        }
    }
    return $config
}

function Find-Entry([string] $Directory, $Package, [int] $Depth = 0) {
    if (!$Directory -or !(Test-Path -LiteralPath $Directory -PathType Container)) { return }
    foreach ($exe in $Package.executables) {
        $path = Join-Path $Directory $exe
        if (Test-Path -LiteralPath $path -PathType Leaf) { return [IO.Path]::GetFullPath($path) }
    }
    if ($Package.okApp) {
        $embedded = Join-Path $Directory "data/apps/$($Package.okApp)"
        $python = Join-Path $embedded 'python/python.exe'
        if ((Test-Path -LiteralPath $python -PathType Leaf) -and
            (Test-Path -LiteralPath (Join-Path $embedded 'working/main.py') -PathType Leaf)) {
            return [IO.Path]::GetFullPath($python)
        }
    }
    if ($Depth -gt 0) {
        foreach ($dir in Get-ChildItem -LiteralPath $Directory -Directory -ErrorAction SilentlyContinue) {
            if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
            Find-Entry $dir.FullName $Package ($Depth - 1)
        }
    }
}

function Find-Tool([string] $Id, $Package) {
    if ($paths.Contains($Id)) {
        $explicit = @(Find-Entry $paths[$Id] $Package 2)
        if ($explicit.Count -ne 1) {
            throw "Expected one executable for $Id at the specified path. Update PathsFile."
        }
        return $explicit[0]
    }

    $roots = @($env:ProgramFiles, [Environment]::GetEnvironmentVariable('ProgramFiles(x86)'),
        (Join-Path $env:LOCALAPPDATA 'Programs'), (Join-Path $env:USERPROFILE 'Downloads'),
        (Join-Path $env:USERPROFILE 'Desktop'))
    foreach ($drive in (Get-PSDrive -PSProvider FileSystem)) {
        $roots += @($drive.Root, (Join-Path $drive.Root 'download'), (Join-Path $drive.Root 'tools'))
    }
    $matchesFound = foreach ($parent in ($roots | Where-Object { $_ } | Select-Object -Unique)) {
        if (!(Test-Path -LiteralPath $parent -PathType Container)) { continue }
        foreach ($prefix in $Package.prefixes) {
            foreach ($dir in Get-ChildItem -LiteralPath $parent -Directory -Filter "$prefix*" -ErrorAction SilentlyContinue) {
                if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
                Find-Entry $dir.FullName $Package 2
            }
        }
    }
    $matchesFound = @($matchesFound | Sort-Object -Unique)
    if ($matchesFound.Count -gt 1) { throw "Multiple local installs for $Id. Choose one in PathsFile." }
    if ($matchesFound.Count -eq 1) { return $matchesFound[0] }

    $managed = @(if (Test-Path -LiteralPath $InstallDirectory -PathType Container) {
        foreach ($directory in Get-ChildItem -LiteralPath $InstallDirectory -Directory -Filter "$Id-*" -ErrorAction SilentlyContinue) {
            if (!($directory.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                Find-Entry $directory.FullName $Package 3
            }
        }
    })
    if ($managed.Count -gt 1) { throw "Multiple managed executables for $Id. Choose one in PathsFile." }
    if ($managed.Count -eq 1) { return $managed[0] }
}

function Install-Portable($Package, [string] $Url, [string] $Hash, [string] $Asset, [string] $Destination) {
    if (Test-Path -LiteralPath $Destination) { throw "Existing directory needs attention: $Destination" }
    $stage = [IO.Path]::GetFullPath((Join-Path $InstallDirectory ('.staging-' + [guid]::NewGuid().ToString('N'))))
    if ([IO.Path]::GetDirectoryName($stage) -ne $InstallDirectory -or
        [IO.Path]::GetDirectoryName($Destination) -ne $InstallDirectory) {
        throw 'Staging and destination must be inside the installation directory.'
    }
    $contents = Join-Path $stage 'contents'
    $archive = Join-Path $stage $Asset
    $extractor = Join-Path $env:SystemRoot 'System32/tar.exe'
    if (!(Test-Path -LiteralPath $extractor -PathType Leaf)) { throw 'Windows tar.exe is required.' }
    [IO.Directory]::CreateDirectory($contents) | Out-Null
    try {
        Invoke-WebRequest -Uri $Url -OutFile $archive -TimeoutSec 900 -MaximumRedirection 5
        if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $Hash) {
            throw "SHA-256 mismatch for $Asset."
        }
        $PSNativeCommandUseErrorActionPreference = $false
        & $extractor -xf $archive -C $contents
        if ($LASTEXITCODE -ne 0) { throw "Could not extract $Asset." }
        $found = @(Find-Entry $contents $Package 3)
        if ($found.Count -ne 1) { throw "Expected one matching executable in $Asset." }
        $relative = [IO.Path]::GetRelativePath($contents, $found[0])
        [IO.Directory]::Move($contents, $Destination)
        return (Join-Path $Destination $relative)
    } finally {
        Remove-Item -LiteralPath $stage -Recurse -Force
    }
}

function Find-ExistingStep($Config, [string] $Id, $Package) {
    foreach ($step in $Config.steps) {
        if ($step.id -eq "game-$Id") { return $step }
        if ([IO.Path]::GetFileName($step.command) -in $Package.executables) {
            # Keep hand-written launches for this tool.
            return $step
        }
    }
}

function New-GameStep([string] $Id, $Package, [string] $Executable, [string] $Runner) {
    $directory = [IO.Path]::GetDirectoryName($Executable)
    if ($Package.okApp -and [IO.Path]::GetFileName($Executable) -eq 'python.exe') {
        $directory = [IO.Path]::GetFullPath((Join-Path $directory '../../../..'))
    }
    return [ordered]@{
        id = "game-$Id"
        name = $Package.name
        enabled = $false
        command = (Join-Path $PSHOME 'pwsh.exe')
        args = @('-NoLogo', '-NoProfile', '-NonInteractive', '-File', $Runner, '-Game', $Id,
            '-Executable', $Executable)
        working_dir = $directory
        timeout_minutes = $Package.timeout
        retry_count = 0
        retry_delay_secs = 5
        pre_command = $null
        post_command = $null
        cleanup_processes = @()
        detached_children = $false
        group = '游戏日常'
        icon = 'gamepad'
        capture_on_failure = $false
    }
}

function Assert-ChainPilotClosed {
    # This app holds a live copy of config.json while it is in the tray.
    if (Get-Process -Name chainpilot -ErrorAction SilentlyContinue) {
        throw 'Exit ChainPilot from the tray (after any current run finishes), then retry -Apply.'
    }
}

$sourceFiles = @('Invoke-Game.ps1', 'games.json', 'Run-Ok.py')
$runtimeName = 'game-setup-' + (($sourceFiles | ForEach-Object {
    (Get-FileHash -LiteralPath (Join-Path $PSScriptRoot $_)).Hash.Substring(0, 16).ToLowerInvariant()
}) -join '-')
$runtimeDirectory = Join-Path $ConfigDirectory $runtimeName
$runner = Join-Path $runtimeDirectory 'Invoke-Game.ps1'
$results = [Collections.Generic.List[object]]::new()
$added = [Collections.Generic.List[object]]::new()
$backup = $null
$failed = $false

$lock = $null
$lockHeld = $false
try {
    if ($Apply) {
        $lockKey = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData(
            [Text.Encoding]::UTF8.GetBytes($ConfigDirectory.ToUpperInvariant())))
        $lock = [Threading.Mutex]::new($false, "Local\ChainPilotGameSetup-$lockKey")
        try { $lockHeld = $lock.WaitOne(0) } catch [Threading.AbandonedMutexException] { $lockHeld = $true }
        if (!$lockHeld) { throw 'Another setup is already using this configuration directory.' }
        Assert-ChainPilotClosed
    }
    $config = Read-ChainConfig
    $chainPilotExe = $null
    foreach ($id in (@('chainpilot') + $selected)) {
        $package = $packages[$id]
        $asset = $package.asset
        $hash = $package.sha256
        if ($id -eq 'ww' -and $WwRegion -eq 'Global') {
            $asset = $package.global.asset
            $hash = $package.global.sha256
        }
        $url = "https://github.com/$($package.upstream)/releases/download/$($package.tag)/$asset"
        $destination = Join-Path $InstallDirectory "$id-$($package.tag)"
        if ($id -eq 'ww' -and $WwRegion -eq 'Global') { $destination += '-global' }
        $row = [ordered]@{ id = $id; name = $package.name; tool = $null; task = $null; path = $null }
        try {
            if ($id -ne 'chainpilot') {
                $existing = Find-ExistingStep $config $id $package
                if ($existing) {
                    $row.task = 'existing'
                    $row.step_id = $existing.id
                    $results.Add($row)
                    continue
                }
            }
            $exe = Find-Tool $id $package
            if ($exe) {
                $row.tool = 'reused'
            } else {
                $row.download = $url
                $row.tool = 'download_required'
                if ($Apply) {
                    $exe = Install-Portable $package $url $hash $asset $destination
                    $row.tool = 'installed'
                }
            }
            $row.path = $exe
            if ($id -eq 'chainpilot') {
                $chainPilotExe = $exe
            } elseif ($Apply -and $exe) {
                $added.Add((New-GameStep $id $package $exe $runner))
                $row.task = 'added_disabled'
            } else {
                $row.task = 'would_add_disabled'
            }
        } catch {
            $failed = $true
            $row.tool = 'blocked'
            $row.message = $_.Exception.Message
        }
        $results.Add($row)
    }
    if ($Apply -and $added.Count) {
        Assert-ChainPilotClosed
        # Re-read after downloads, so edits made during a long download are retained.
        $config = Read-ChainConfig
        $steps = @($config.steps | Where-Object { $_ })
        foreach ($step in $added) {
            $id = $step.id.Substring(5)
            $existing = Find-ExistingStep $config $id $packages[$id]
            if ($existing) {
                $row = $results | Where-Object { $_.id -eq $id }
                $row.task = 'existing'
                $row.step_id = $existing.id
            } else {
                $steps += $step
            }
        }
        if ($steps.Count -gt @($config.steps | Where-Object { $_ }).Count) {
            [IO.Directory]::CreateDirectory($runtimeDirectory) | Out-Null
            foreach ($file in $sourceFiles) {
                $source = Join-Path $PSScriptRoot $file
                $target = Join-Path $runtimeDirectory $file
                if (!(Test-Path -LiteralPath $target)) { [IO.File]::Copy($source, $target) }
                if ((Get-FileHash -LiteralPath $target).Hash -ne (Get-FileHash -LiteralPath $source).Hash) {
                    throw "The stored runner does not match the setup files: $target"
                }
            }
            $config.steps = $steps
            $token = [guid]::NewGuid().ToString('N')
            $temporary = Join-Path $ConfigDirectory "config.setup-$token.tmp"
            try {
                $json = ConvertTo-Json -InputObject $config -Depth 100 -WarningAction Stop
                [IO.File]::WriteAllText($temporary, $json + [Environment]::NewLine)
                Assert-ChainPilotClosed
                if ([IO.File]::Exists($configPath)) {
                    $backup = Join-Path $ConfigDirectory "config.before-game-setup-$token.json"
                    [IO.File]::Replace($temporary, $configPath, $backup)
                } else {
                    [IO.File]::Move($temporary, $configPath)
                }
            } finally {
                [IO.File]::Delete($temporary)
            }
        }
    }
} finally {
    if ($lockHeld) { $lock.ReleaseMutex() }
    if ($lock) { $lock.Dispose() }
}

[ordered]@{
    mode = $(if ($Apply) { 'apply' } else { 'preview' })
    config_path = $configPath
    backup_path = $backup
    chainpilot_path = $chainPilotExe
    results = $results.ToArray()
} | ConvertTo-Json -Depth 7
if ($failed) { exit 2 }
