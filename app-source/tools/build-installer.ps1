[CmdletBinding()]
param(
    [string]$Version = '',
    [string]$RuntimeDir = $env:DRA_RUNTIME_DIR,
    [string]$AsarPath = '',
    [string]$VendorDir = '',
    [string]$OutputDir = '',
    [string]$InnoCompiler = '',
    [switch]$KeepStage
)

$ErrorActionPreference = 'Stop'
$sourceRoot = Split-Path -Parent $PSScriptRoot

if (-not $Version) {
    $package = Get-Content -LiteralPath (Join-Path $sourceRoot 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $Version = [string]$package.version
}
if (-not $RuntimeDir) {
    throw 'RuntimeDir is required. Pass -RuntimeDir <installed Electron runtime directory> or set DRA_RUNTIME_DIR.'
}
$RuntimeDir = (Resolve-Path -LiteralPath $RuntimeDir).Path
if (-not $AsarPath) { $AsarPath = Join-Path $RuntimeDir 'resources\app.asar' }
if (-not $VendorDir) { $VendorDir = Join-Path $sourceRoot 'vendor' }
if (-not $OutputDir) { $OutputDir = Join-Path $sourceRoot 'dist-installer' }

$AsarPath = (Resolve-Path -LiteralPath $AsarPath).Path
$VendorDir = (Resolve-Path -LiteralPath $VendorDir).Path
New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null
$OutputDir = (Resolve-Path -LiteralPath $OutputDir).Path

if (-not $InnoCompiler) {
    $candidates = @(
        (Join-Path $env:LOCALAPPDATA 'Programs\Inno Setup 6\ISCC.exe'),
        'C:\Program Files (x86)\Inno Setup 6\ISCC.exe',
        'C:\Program Files\Inno Setup 6\ISCC.exe'
    )
    $InnoCompiler = $candidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
}
if (-not $InnoCompiler -or -not (Test-Path -LiteralPath $InnoCompiler)) {
    throw 'Inno Setup 6 compiler ISCC.exe was not found. Install Inno Setup 6 or pass -InnoCompiler.'
}

$appExe = Get-ChildItem -LiteralPath $RuntimeDir -File -Filter '*.exe' |
    Where-Object { $_.Name -notmatch '^(unins|.*Setup.*)' } |
    Sort-Object Length -Descending |
    Select-Object -First 1
if (-not $appExe) { throw "Application executable was not found in $RuntimeDir" }

$readme = Get-ChildItem -LiteralPath $RuntimeDir -File -Filter '*.txt' |
    Where-Object { $_.Name -ne 'LICENSE.electron.txt' } |
    Select-Object -First 1
if (-not $readme) { throw "Readme .txt was not found in $RuntimeDir" }

$runtimeFiles = @(
    'd3dcompiler_47.dll', 'ffmpeg.dll', 'libEGL.dll', 'libGLESv2.dll',
    'vk_swiftshader.dll', 'vulkan-1.dll', 'icudtl.dat', 'snapshot_blob.bin',
    'v8_context_snapshot.bin', 'chrome_100_percent.pak', 'chrome_200_percent.pak',
    'resources.pak', 'vk_swiftshader_icd.json', 'LICENSE.electron.txt',
    'LICENSES.chromium.html', 'app.ico', 'ChineseSimplified.isl'
)
foreach ($name in $runtimeFiles) {
    $path = Join-Path $RuntimeDir $name
    if (-not (Test-Path -LiteralPath $path)) { throw "Required runtime file is missing: $path" }
}
foreach ($locale in @('zh-CN.pak', 'en-US.pak')) {
    $path = Join-Path $RuntimeDir "locales\$locale"
    if (-not (Test-Path -LiteralPath $path)) { throw "Required locale file is missing: $path" }
}

$stageDir = Join-Path $OutputDir ".stage-v$Version"
$resolvedOutput = [IO.Path]::GetFullPath($OutputDir)
$resolvedStage = [IO.Path]::GetFullPath($stageDir)
if (-not $resolvedStage.StartsWith($resolvedOutput, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Refusing to clean a stage directory outside OutputDir: $resolvedStage"
}
if (Test-Path -LiteralPath $stageDir) { Remove-Item -LiteralPath $stageDir -Recurse -Force }
New-Item -ItemType Directory -Force -Path $stageDir, (Join-Path $stageDir 'locales'), (Join-Path $stageDir 'resources\app.asar.unpacked') | Out-Null

Copy-Item -LiteralPath $appExe.FullName -Destination (Join-Path $stageDir $appExe.Name)
foreach ($name in $runtimeFiles) {
    Copy-Item -LiteralPath (Join-Path $RuntimeDir $name) -Destination (Join-Path $stageDir $name)
}
foreach ($locale in @('zh-CN.pak', 'en-US.pak')) {
    Copy-Item -LiteralPath (Join-Path $RuntimeDir "locales\$locale") -Destination (Join-Path $stageDir "locales\$locale")
}
Copy-Item -LiteralPath $readme.FullName -Destination (Join-Path $stageDir $readme.Name)
Copy-Item -LiteralPath $AsarPath -Destination (Join-Path $stageDir 'resources\app.asar')
Copy-Item -LiteralPath $VendorDir -Destination (Join-Path $stageDir 'resources\app.asar.unpacked\vendor') -Recurse

$vendorMeasure = Get-ChildItem -LiteralPath $VendorDir -Recurse -File | Measure-Object Length -Sum
$asarHash = (Get-FileHash -LiteralPath $AsarPath -Algorithm SHA256).Hash
$versionInfo = if ($Version -match '^\d+\.\d+\.\d+$') { "$Version.0" } else { $Version }
$setupScript = Join-Path $sourceRoot 'setup.iss'
$arguments = @(
    "/DMyAppVersion=$Version",
    "/DMyAppVersionInfo=$versionInfo",
    "/DStageDir=$stageDir",
    "/DOutputDir=$OutputDir",
    $setupScript
)

Write-Host "Building installer v$Version"
Write-Host "RuntimeDir: $RuntimeDir"
Write-Host "AppExe: $($appExe.FullName)"
Write-Host "Asar: $AsarPath ($asarHash)"
Write-Host "Vendor: $VendorDir ($($vendorMeasure.Count) files, $($vendorMeasure.Sum) bytes)"
& $InnoCompiler @arguments
if ($LASTEXITCODE -ne 0) { throw "ISCC failed with exit code $LASTEXITCODE" }

$installer = Join-Path $OutputDir "DouyinReplyAssistant-Setup-v$Version.exe"
if (-not (Test-Path -LiteralPath $installer)) { throw "Installer was not produced: $installer" }
$item = Get-Item -LiteralPath $installer
$result = [ordered]@{
    version = $Version
    installer = $item.FullName
    size = $item.Length
    sha256 = (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash
    asarSha256 = $asarHash
    vendorFiles = $vendorMeasure.Count
    vendorBytes = $vendorMeasure.Sum
    stageDir = $stageDir
}
$result | ConvertTo-Json

if (-not $KeepStage) {
    Remove-Item -LiteralPath $stageDir -Recurse -Force
}
