# PowerShell 5.1 and 7. No global execution-policy or privilege changes.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Get-LocalDirectory {
    param([string]$Path)
    if ($Path -notmatch '^[a-zA-Z]:[\\/]' -or $Path.Substring(2).Contains(':')) {
        throw '必须提供本机绝对路径'
    }
    $full = [IO.Path]::GetFullPath($Path).TrimEnd('\','/')
    if ($full.Length -lt 4) { throw '请指定子目录，不要使用整个磁盘' }
    return $full
}

function New-WorkDirectory {
    param([string]$Parent)
    $folder = Join-Path (Get-LocalDirectory $Parent) ("cp-stage-" + [guid]::NewGuid().ToString('N'))
    [IO.Directory]::CreateDirectory($folder).FullName
}

function Remove-WorkDirectory {
    param([string]$Folder, [string]$Parent)
    $actual = [IO.Path]::GetFullPath($Folder)
    if ([IO.Path]::GetDirectoryName($actual) -ne (Get-LocalDirectory $Parent) -or
        [IO.Path]::GetFileName($actual) -notmatch '^cp-stage-[0-9a-f]{32}$') {
        throw '临时目录不匹配，已停止清理'
    }
    if ([IO.Directory]::Exists($actual)) {
        if ([IO.File]::GetAttributes($actual) -band [IO.FileAttributes]::ReparsePoint) {throw '不清理目录链接'}
        Remove-Item -LiteralPath $actual -Force -Recurse
    }
}

function Get-GitHubRelease {
    param([string]$Repo,[string]$Tag = 'latest')
    if ($Repo -notmatch '^[\w.-]+/[\w.-]+$' -or $Tag -notmatch '^[\w.-]+$') {throw 'GitHub 项目或标签无效'}
    $endpoint = if ($Tag -eq 'latest') {'latest'} else {"tags/$Tag"}
    $release = Invoke-RestMethod -UseBasicParsing -TimeoutSec 35 -Headers @{Accept='application/vnd.github+json';'User-Agent'='ChainPilot-Setup'} -Uri "https://api.github.com/repos/$Repo/releases/$endpoint"
    if ($release.draft -or $release.prerelease -or ($Tag -ne 'latest' -and $release.tag_name -cne $Tag)) {throw "找不到正式版 $Repo $Tag"}
    return $release
}

function Get-ReleaseFile {
    param($Release,[string]$Repo,[string]$Pattern)
    $matchesFound = @($Release.assets | Where-Object { $_.name -match $Pattern })
    if ($matchesFound.Count -ne 1) {throw "$Repo 没有唯一匹配的安装包，请检查上游版本"}
    $asset = $matchesFound[0]
    if (!$asset.PSObject.Properties['digest'] -or $asset.digest -notmatch '^sha256:[0-9a-f]{64}$') {
        throw "$Repo 未提供有效 SHA-256，已停止下载"
    }
    return [pscustomobject]@{repo=$Repo;tag=$Release.tag_name;asset=$asset.name;sha256=$asset.digest.Substring(7);size=$asset.size;url=$asset.browser_download_url}
}

function Test-FileDigest {
    param([string]$File, [string]$Digest)
    if ($Digest -notmatch '^[a-f0-9]{64}$' -or (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash -ne $Digest) {
        throw '下载文件的 SHA-256 不符，未解压或执行'
    }
}

function Receive-VerifiedFile {
    param($Asset,[string]$Folder)
    if ($Asset.repo -notmatch '^[\w.-]+/[\w.-]+$' -or $Asset.tag -notmatch '^[\w.-]+$' -or
        $Asset.asset -notmatch '^[A-Za-z0-9_-][A-Za-z0-9_.-]+$' -or $Asset.sha256 -notmatch '^[a-f0-9]{64}$' -or
        $Asset.size -le 0 -or $Asset.size -gt 3GB) {throw '发布元数据无效'}
    $url = "https://github.com/$($Asset.repo)/releases/download/$($Asset.tag)/$($Asset.asset)"
    if ($Asset.url -ne $url) {throw '安装包不属于指定 GitHub 仓库和标签'}
    $file = Join-Path $Folder $Asset.asset
    $ProgressPreference='SilentlyContinue'
    Invoke-WebRequest -UseBasicParsing -Uri $url -TimeoutSec 900 -OutFile $file -MaximumRedirection 5
    if ((Get-Item -LiteralPath $file).Length -ne $Asset.size) {throw '文件长度不符，下载可能已中断'}
    Test-FileDigest $file $Asset.sha256
    return $file
}

function Assert-ArchiveName {
    param([string]$Name)
    if (!$Name -or $Name -match '^[\\/]|[\x00-\x1f:*?"<>|]|(^|[\\/])(\.\.?|CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])([\\/.]|$)|[. ]([\\/]|$)') {
        throw "压缩包内路径不安全：$Name"
    }
}

function Expand-VerifiedArchive {
    param([string]$File,[string]$Destination)
    if (Test-Path -LiteralPath $Destination) { throw '解压位置已存在' }
    $root = [IO.Directory]::CreateDirectory($Destination).FullName
    if ($File.EndsWith('.zip',[StringComparison]::OrdinalIgnoreCase)) {
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $zip = [IO.Compression.ZipFile]::OpenRead($File)
        try {
            $size = [long]0
            if ($zip.Entries.Count -gt 100000) { throw '压缩包文件过多' }
            foreach ($entry in $zip.Entries) {
                Assert-ArchiveName $entry.FullName
                $size += $entry.Length
                if ($size -gt 12GB) { throw '解压后体积超过限制' }
                if ($entry.PSObject.Properties['ExternalAttributes'] -and
                    ((($entry.ExternalAttributes -shr 16) -band 0xf000) -eq 0xa000 -or ($entry.ExternalAttributes -band 0x400))) {
                    throw '压缩包包含链接'
                }
                $out = [IO.Path]::GetFullPath([IO.Path]::Combine($root,$entry.FullName))
                if (!$out.StartsWith(($root+'\'),[StringComparison]::OrdinalIgnoreCase)) {throw '解压路径越界'}
                if ($entry.FullName -match '[\\/]$') {
                    [void][IO.Directory]::CreateDirectory($out)
                } else {
                    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($out))
                    [IO.Compression.ZipFileExtensions]::ExtractToFile($entry,$out,$false)
                }
            }
        } finally { $zip.Dispose() }
    } elseif ($File.EndsWith('.7z',[StringComparison]::OrdinalIgnoreCase)) {
        # The Windows inbox libarchive handles the official BetterGI 7z package.
        $tar = Join-Path ([Environment]::SystemDirectory) 'tar.exe'
        if (!(Test-Path -LiteralPath $tar)) {throw '此 Windows 缺少 tar.exe，请手工解压并指定助手目录'}
        $listing = @(& $tar -tf $File)
        if ($LASTEXITCODE -or !$listing.Count) {throw '无法读取 7z 目录，请手工解压并指定助手目录'}
        foreach ($name in $listing) { Assert-ArchiveName $name }
        & $tar -xf $File -C $root
        if ($LASTEXITCODE) {throw '7z 解压失败，请用 7-Zip 手动解压后指定目录'}
    } else { throw '只支持 ZIP 和 7z 便携包' }
}

function Get-ChainPilotPackage {
    param([string]$Version,[string]$Folder)
    $repo = 'Selenyc/chainpilot'
    $tag = "v$Version"
    $name = "chainpilot-$tag-windows-x64-portable.zip"
    $release = Get-GitHubRelease $repo $tag
    $digestFile = Receive-VerifiedFile (Get-ReleaseFile $release $repo '^SHA256SUMS\.txt$') $Folder
    $asset = Get-ReleaseFile $release $repo ('^'+[regex]::Escape($name)+'$')
    $line = [IO.File]::ReadAllText($digestFile).Trim()
    if ($line -ne "$($asset.sha256)  $name") { throw '版本校验表和发布的 SHA-256 不一致' }
    $file = Receive-VerifiedFile $asset $Folder
    $dest = Join-Path $Folder 'package'
    Expand-VerifiedArchive $file $dest
    return $dest
}

function Install-ChainPilotFiles {
    param([string]$Source,[string]$Destination,[switch]$Upgrade)
    $files = @('chainpilot.exe','setup.ps1','setup\Deployment.psm1','setup\catalog.json','AGENTS.md',
        'config.example.json','README.md','README.zh-CN.md','LICENSE','CHANGELOG.md','SECURITY.md',
        'THIRD_PARTY_NOTICES.md','RUST-STDLIB-COPYRIGHT.html')
    $pending = @()
    foreach ($name in $files) {
        $src = Join-Path $Source $name
        $dst = Join-Path $Destination $name
        if (![IO.File]::Exists($src)) { throw "便携包不完整：$name" }
        if ([IO.File]::Exists($dst)) {
            if ((Get-FileHash -LiteralPath $src).Hash -eq (Get-FileHash -LiteralPath $dst).Hash) { continue }
            if (!$Upgrade) {throw "现有文件与发布包不同，请确认升级后加 -Upgrade：$name"}
        }
        $pending += $name
    }
    if (!$pending.Count) {return}
    $targetExe=Join-Path $Destination 'chainpilot.exe'
    if ([IO.File]::Exists($targetExe) -and
        (Get-Process -Name chainpilot -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $targetExe })) {
        throw '请先从托盘退出正在运行的ChainPilot'
    }
    $parent = [IO.Directory]::CreateDirectory($Destination).FullName
    $staging = New-WorkDirectory $parent
    $backup = Join-Path $parent ('backups\'+[guid]::NewGuid().ToString('N'))
    $written = @()
    try {
        foreach ($name in $pending) {
            $staged=Join-Path $staging $name
            [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($staged))
            [IO.File]::Copy((Join-Path $Source $name),$staged)
        }
        foreach ($name in $pending) {
            $target=Join-Path $parent $name
            [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target))
            if ([IO.File]::Exists($target)) {
                $prior=Join-Path $backup $name
                [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($prior))
                [IO.File]::Replace((Join-Path $staging $name),$target,$prior)
            } else {
                [IO.File]::Move((Join-Path $staging $name),$target)
            }
            $written += $name
        }
    } catch {
        foreach ($name in $written) {
            $target=Join-Path $parent $name
            $prior=Join-Path $backup $name
            if ([IO.File]::Exists($prior)) { [IO.File]::Replace($prior,$target,(Join-Path $staging $name)) }
            else { [IO.File]::Move($target,(Join-Path $staging $name)) }
        }
        throw
    } finally {Remove-WorkDirectory $staging $parent}
}

function Invoke-SetupRequest {
    param([string]$Exe,[hashtable]$Request,[string]$Folder)
    $id = [guid]::NewGuid().ToString('N')
    $inputFile = Join-Path $Folder "$id.request.json"
    $result = Join-Path $Folder "$id.result.json"
    [IO.File]::WriteAllText($inputFile,($Request | ConvertTo-Json -Depth 12 -Compress),[Text.UTF8Encoding]::new($false))
    $proc = Start-Process -FilePath $Exe -ArgumentList ('--setup "{0}" "{1}"' -f $inputFile,$result) -WindowStyle Hidden -PassThru
    if (!$proc.WaitForExit(150000)) {throw '部署检查超时。请检查授权窗口和程序状态，勿重复提交'}
    if (![IO.File]::Exists($result)) { throw "未生成检查结果（退出码 $($proc.ExitCode)），请使用普通权限，检查是否勾选了始终以管理员身份运行" }
    $report = [IO.File]::ReadAllText($result) | ConvertFrom-Json
    if ($proc.ExitCode -ne 0) {throw $report.error}
    return $report
}

function Get-SetupEnvironment {
    $webview = $null
    $key = 'Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
    foreach ($k in "HKLM:\Software\WOW6432Node\$key","HKCU:\Software\$key") {
        $pv = Get-ItemPropertyValue -LiteralPath $k -Name pv -ErrorAction SilentlyContinue
        if ($pv -and ($pv -as [version]) -gt [version]'0.0.0.0') { $webview=$pv; break }
    }
    $vc = Get-ItemPropertyValue -LiteralPath 'HKLM:\SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64' -Name Installed -ErrorAction SilentlyContinue
    $missing = @()
    if (!$webview) { $missing += 'Microsoft.EdgeWebView2Runtime' }
    if ($vc -ne 1) { $missing += 'Microsoft.VCRedist.2015+.x64' }
    [pscustomobject]@{webview2=$webview;vc_runtime=($vc -eq 1);missing=$missing;winget=[IO.File]::Exists((Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Microsoft\WindowsApps\winget.exe'))}
}

function Install-SetupDependencies {
    $state=Get-SetupEnvironment
    if (!$state.missing.Count) {return}
    if (!$state.winget) {throw '缺少 WinGet，请先安装 Microsoft 应用安装程序，或手工安装缺失的运行库'}
    foreach ($package in $state.missing) {
        $winget = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Microsoft\WindowsApps\winget.exe'
        $job = Start-Process -FilePath $winget -WindowStyle Hidden -PassThru -ArgumentList @(
            'install','--source','winget','--exact','--id',$package,'--silent','--disable-interactivity'
        )
        if (!$job.WaitForExit(600000)) {throw "$package 安装超时，请检查现有进程，不要重复安装"}
        if ($job.ExitCode -ne 0) {throw "$package 安装未完成（$($job.ExitCode)）。请检查 WinGet 协议、网络或系统授权"}
    }
    if ((Get-SetupEnvironment).missing.Count) {throw '安装后仍有缺失的运行库，请检查 WinGet 或重启后重试'}
}

function Install-Assistant {
    param($Item,$Asset,[string]$Destination)
    $parent = [IO.Path]::GetDirectoryName((Get-LocalDirectory $Destination))
    $work = New-WorkDirectory $parent
    try {
        if ([IO.Directory]::Exists($Destination) -or [IO.File]::Exists($Destination)) {throw "目录已存在，保留原内容：$Destination"}
        $file = Receive-VerifiedFile $Asset $work
        $extract = Join-Path $work 'unpacked'
        Expand-VerifiedArchive $file $extract
        $candidates = @($extract) + @([IO.Directory]::GetDirectories($extract))
        $roots = @()
        foreach ($folder in $candidates) {
            foreach ($name in $Item.markers) {
                if ([IO.File]::Exists((Join-Path $folder $name))) {
                    $roots += $folder
                    break
                }
            }
        }
        if ($roots.Count -ne 1) {throw '发布包的程序入口与预期不符，已停止安装'}
        # Seed only the path on a freshly extracted package. No previous settings,
        # vendor consent flags, accounts, task groups or credentials are copied.
        if ($Item.games.Count -eq 1) {
            if ($Item.id -eq 'zzz') {
                $fileName=Join-Path $roots[0] 'config\01\game_account.yml'
                if (![IO.File]::Exists($fileName)) {
                    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($fileName))
                    $gamePath=$Item.games[0].Replace("'","''")
                    [IO.File]::WriteAllText($fileName,"game_path: '$gamePath'"+[char]10)
                }
            }
            if ($Item.id -eq 'genshin') {
                $fileName=Join-Path $roots[0] 'User\config.json'
                if (![IO.File]::Exists($fileName)) {
                    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($fileName))
                    $settings=@{genshinStartConfig=@{installPath=$Item.games[0]}}
                    [IO.File]::WriteAllText($fileName,($settings|ConvertTo-Json -Depth 4))
                }
            }
        }
        $receipt = Join-Path $roots[0] 'chainpilot-install.json'
        if (Test-Path -LiteralPath $receipt) {throw '发布包包含不应存在的安装记录'}
        [IO.File]::WriteAllText($receipt,($Asset | Select-Object repo,tag,asset,sha256 | ConvertTo-Json))
        [IO.Directory]::Move($roots[0],$Destination)
    } finally { Remove-WorkDirectory $work $parent }
}

function Get-AssistantUpdates {
    param($Item)
    $source=$Item.release
    $release=Get-GitHubRelease $source.repo
    $available=Get-ReleaseFile $release $source.repo $source.pattern
    $installed=$null
    if ($Item.tools.Count -eq 1) {
        $receipt=Join-Path $Item.tools[0] 'chainpilot-install.json'
        if ([IO.File]::Exists($receipt)) {
            $saved=[IO.File]::ReadAllText($receipt) | ConvertFrom-Json
            if ($saved.repo -eq $source.repo -and $saved.sha256 -match '^[0-9a-f]{64}$') {$installed=$saved}
        }
    }
    $upgrade=$false
    if ($installed) {
        $currentVersion = $installed.tag.TrimStart('v') -as [version]
        $candidateVersion = $available.tag.TrimStart('v') -as [version]
        if ($currentVersion -and $candidateVersion) {$upgrade=$candidateVersion -gt $currentVersion}
    }
    return [pscustomobject]@{id=$Item.id; installed=$installed; latest=$available; upgrade=$upgrade}
}

Export-ModuleMember -Function Get-LocalDirectory,New-WorkDirectory,Remove-WorkDirectory,Get-ChainPilotPackage,Install-ChainPilotFiles,Invoke-SetupRequest,Get-SetupEnvironment,Install-SetupDependencies,Install-Assistant,Get-AssistantUpdates
