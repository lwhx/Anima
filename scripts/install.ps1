$ErrorActionPreference = 'Stop'

$Repo = 'lwhx/Anima'
$InstallDir = if ($env:ANIMA_INSTALL_DIR) {
  $env:ANIMA_INSTALL_DIR
} else {
  Join-Path $env:LOCALAPPDATA 'Anima\bin'
}

$Version = $env:ANIMA_VERSION
if ($Version -and $Version.Trim().Length -gt 0) {
  $BaseUrl = "https://github.com/$Repo/releases/download/$($Version.Trim())"
} else {
  $BaseUrl = "https://github.com/$Repo/releases/latest/download"
}

$ArchRaw = ''
try {
  $ArchRaw = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
} catch {
  $ArchRaw = ''
}
if (-not $ArchRaw -and $env:PROCESSOR_ARCHITECTURE) {
  $ArchRaw = $env:PROCESSOR_ARCHITECTURE.ToLowerInvariant()
}

if ($ArchRaw -eq 'arm64' -or $ArchRaw -eq 'aarch64') {
  $ArchiveName = 'anima-windows-arm64.zip'
} else {
  $ArchiveName = 'anima-windows-x64.zip'
}
$ZipUrl = "$BaseUrl/$ArchiveName"
$SumsUrl = "$BaseUrl/SHA256SUMS.txt"

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
$TmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("anima-install-" + [System.Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $TmpDir | Out-Null

try {
  $ZipPath = Join-Path $TmpDir $ArchiveName
  Write-Host "Downloading $ZipUrl..." -ForegroundColor Cyan
  Invoke-WebRequest -Uri $ZipUrl -OutFile $ZipPath -UseBasicParsing

  $SumsPath = Join-Path $TmpDir 'SHA256SUMS.txt'
  try {
    Invoke-WebRequest -Uri $SumsUrl -OutFile $SumsPath -UseBasicParsing
    $MatchLine = Select-String -Path $SumsPath -Pattern " $ArchiveName$" | Select-Object -First 1
    if ($MatchLine) {
      $Expected = ($MatchLine.Line -split '\s+')[0].ToLowerInvariant()
      $Actual = (Get-FileHash -Path $ZipPath -Algorithm SHA256).Hash.ToLowerInvariant()
      if ($Expected -ne $Actual) {
        throw "SHA256 mismatch for $ArchiveName (expected $Expected, got $Actual)"
      }
      Write-Host 'Verified SHA256 checksum.' -ForegroundColor Green
    }
  } catch [System.Net.WebException] {
    Write-Host 'SHA256SUMS.txt unavailable; skipping checksum verification.' -ForegroundColor Yellow
  }

  $ExtractDir = Join-Path $TmpDir 'extract'
  Expand-Archive -Path $ZipPath -DestinationPath $ExtractDir -Force
  $TargetExe = Join-Path $InstallDir 'anima.exe'
  Copy-Item -Path (Join-Path $ExtractDir 'anima.exe') -Destination $TargetExe -Force

  $UserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (-not $UserPath) { $UserPath = '' }
  $PathEntries = $UserPath -split ';' | Where-Object { $_ -and $_.Trim() -ne '' }
  if ($PathEntries -notcontains $InstallDir) {
    $NewPath = if ($UserPath.TrimEnd(';')) { "$($UserPath.TrimEnd(';'));$InstallDir" } else { $InstallDir }
    [Environment]::SetEnvironmentVariable('Path', $NewPath, 'User')
    if (($env:Path -split ';') -notcontains $InstallDir) {
      $env:Path = "$InstallDir;$env:Path"
    }
    Write-Host "Added $InstallDir to user PATH." -ForegroundColor Green
  }

  Write-Host "`nInstalled Anima to $TargetExe" -ForegroundColor Green
  & $TargetExe --version
  Write-Host "`nNext steps:"
  Write-Host "  1. Initialize workspace & start daemon:"
  Write-Host "       anima init --root C:\path\to\your\workspace"
  Write-Host "       anima start            # or: anima service install --root C:\path\to\your\workspace"
  Write-Host "     Upgrading? Keep the existing configuration; run anima restart and reload the updated extension."
  Write-Host "  2. Download ready-to-load browser extension packages (zero build needed):"
  Write-Host "       Chrome / Edge / Brave : $BaseUrl/anima-bridge-chrome.zip"
  Write-Host "       Firefox (121+ MV3)    : $BaseUrl/anima-bridge-firefox.xpi"
  Write-Host "     Chrome: unzip -> chrome://extensions/ -> Developer mode -> Load unpacked."
  Write-Host "     Firefox: about:debugging#/runtime/this-firefox -> Load Temporary Add-on -> select .xpi."
} finally {
  if (Test-Path $TmpDir) {
    Remove-Item -Path $TmpDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
