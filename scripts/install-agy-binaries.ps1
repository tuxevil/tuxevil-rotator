<#
.SYNOPSIS
On-demand installer and extractor for Antigravity `language_server.exe` and `agy.exe` on Windows.
#>
param(
  [switch]$CheckOnly,
  [switch]$LsOnly,
  [switch]$AgyOnly,
  [switch]$Force,
  [switch]$Quiet
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
  # Ignore if platform enforces modern TLS defaults
}

$ANTIGRAVITY_DOWNLOAD_PAGE = "https://antigravity.google/download"
$AGY_CLI_INSTALL_URL = "https://antigravity.google/cli/install.ps1"
$FALLBACK_HUB_BASE = "https://storage.googleapis.com/antigravity-public/antigravity-hub/2.38.0-4725664708952064"

$installLs = -not $AgyOnly
$installAgy = -not $LsOnly

function Write-Info([string]$msg) {
  if (-not $Quiet) {
    Write-Output "[agy-install] $msg"
  }
}

function Find-LanguageServerBinary {
  foreach ($envName in @("TUXEVIL_ROTATOR_AGY_LS_BIN", "PI_ROTATOR_AGY_LS_BIN", "ANTIGRAVITY_AGY_LS_BIN")) {
    $val = [Environment]::GetEnvironmentVariable($envName)
    if ($val -and (Test-Path -LiteralPath $val -PathType Leaf)) {
      return $val
    }
  }

  $localAppData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $HOME "AppData\Local" }
  $candidates = @(
    (Join-Path $localAppData "Programs\Antigravity\resources\bin\language_server.exe"),
    (Join-Path $localAppData "antigravity-ls\resources\bin\language_server.exe"),
    (Join-Path $localAppData "antigravity-ls\language_server.exe")
  )
  foreach ($c in $candidates) {
    if (Test-Path -LiteralPath $c -PathType Leaf) {
      return $c
    }
  }
  return $null
}

function Find-AgyBinary {
  foreach ($envName in @("TUXEVIL_ROTATOR_AGY_CLI_BIN", "PI_ROTATOR_AGY_CLI_BIN", "ANTIGRAVITY_AGY_CLI_BIN")) {
    $val = [Environment]::GetEnvironmentVariable($envName)
    if ($val -and (Test-Path -LiteralPath $val -PathType Leaf)) {
      return $val
    }
  }

  $localAppData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $HOME "AppData\Local" }
  $candidates = @(
    (Join-Path $localAppData "agy\bin\agy.exe"),
    (Join-Path $localAppData "Programs\Antigravity\bin\agy.cmd")
  )
  foreach ($c in $candidates) {
    if (Test-Path -LiteralPath $c -PathType Leaf) {
      return $c
    }
  }

  foreach ($name in @("agy.exe", "agy.cmd", "agy", "antigravity.exe")) {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) {
      return $cmd.Source
    }
  }
  return $null
}

function Find-SevenZip {
  foreach ($name in @("7z.exe", "7za.exe", "7z")) {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) { return $cmd.Source }
  }
  foreach ($p in @(
    "$env:ProgramFiles\7-Zip\7z.exe",
    "${env:ProgramFiles(x86)}\7-Zip\7z.exe"
  )) {
    if ($p -and (Test-Path -LiteralPath $p -PathType Leaf)) { return $p }
  }
  return $null
}

function Resolve-WindowsHubUrl {
  $arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
  if ($arch -eq "arm64") {
    $osTag = "windows-arm"
    $exeName = "Antigravity-arm64.exe"
  } else {
    $osTag = "windows-x64"
    $exeName = "Antigravity-x64.exe"
  }

  try {
    $resp = Invoke-WebRequest -Uri $ANTIGRAVITY_DOWNLOAD_PAGE -UseBasicParsing -TimeoutSec 15
    $pattern = "https://[^`"' <>]+antigravity-hub/[^`"' <>]+/$osTag/$([regex]::Escape($exeName))"
    $match = [regex]::Match($resp.Content, $pattern)
    if ($match.Success) {
      return $match.Value
    }
  } catch {
    # Fallback below
  }
  return "$FALLBACK_HUB_BASE/$osTag/$exeName"
}

function Install-AgyCli {
  Write-Info "Installing agy CLI via official PowerShell bootstrapper..."
  $scriptText = Invoke-RestMethod -Uri $AGY_CLI_INSTALL_URL -TimeoutSec 30
  Invoke-Expression $scriptText
}

function Install-LanguageServer {
  $url = Resolve-WindowsHubUrl
  $localAppData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $HOME "AppData\Local" }
  $workDir = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-ls-install-" + [System.Guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Path $workDir -Force | Out-Null

  try {
    $installerPath = Join-Path $workDir "Antigravity-setup.exe"
    Write-Info "Downloading Antigravity installer from $url..."
    Invoke-WebRequest -Uri $url -OutFile $installerPath -UseBasicParsing -TimeoutSec 300

    $sevenZip = Find-SevenZip
    if ($sevenZip) {
      Write-Info "Extracting only language_server.exe with 7-Zip ($sevenZip)..."
      $stageDir = Join-Path $workDir "stage"
      New-Item -ItemType Directory -Path $stageDir -Force | Out-Null
      & $sevenZip x -y "-o$stageDir" $installerPath | Out-Null

      $targetDir = Join-Path $localAppData "antigravity-ls\resources\bin"
      New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
      $targetExe = Join-Path $targetDir "language_server.exe"

      $direct = Get-ChildItem -Path $stageDir -Recurse -Filter "language_server.exe" -File -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($direct) {
        Copy-Item -LiteralPath $direct.FullName -Destination $targetExe -Force
        Write-Info "Extracted language_server.exe to $targetExe"
        return
      }

      $innerArchive = Get-ChildItem -Path $stageDir -Recurse -Filter "app-*.7z" -File -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($innerArchive) {
        $innerOut = Join-Path $workDir "inner"
        New-Item -ItemType Directory -Path $innerOut -Force | Out-Null
        & $sevenZip x -y "-o$innerOut" $innerArchive.FullName "resources\bin\language_server.exe" | Out-Null
        $extracted = Get-ChildItem -Path $innerOut -Recurse -Filter "language_server.exe" -File -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($extracted) {
          Copy-Item -LiteralPath $extracted.FullName -Destination $targetExe -Force
          Write-Info "Extracted language_server.exe to $targetExe"
          return
        }
      }
      Write-Info "7-Zip extraction did not find language_server.exe directly; falling back to silent NSIS install."
    }

    Write-Info "Running silent NSIS installer..."
    $proc = Start-Process -FilePath $installerPath -ArgumentList "/S" -Wait -PassThru -NoNewWindow
    if ($proc.ExitCode -ne 0) {
      throw "Antigravity NSIS installer exited with code $($proc.ExitCode)"
    }
  } finally {
    Remove-Item -LiteralPath $workDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}

$lsPath = Find-LanguageServerBinary
$agyPath = Find-AgyBinary

if ($CheckOnly) {
  Write-Output "LS_BIN=$lsPath"
  Write-Output "AGY_BIN=$agyPath"
  if ($installLs -and -not $lsPath) { exit 1 }
  if ($installAgy -and -not $agyPath) { exit 1 }
  exit 0
}

if ($installAgy -and ($Force -or -not $agyPath)) {
  Install-AgyCli
  $agyPath = Find-AgyBinary
  if (-not $agyPath) {
    throw "agy.exe installation completed but binary could not be located."
  }
}

if ($installLs -and ($Force -or -not $lsPath)) {
  Install-LanguageServer
  $lsPath = Find-LanguageServerBinary
  if (-not $lsPath) {
    throw "language_server.exe installation completed but binary could not be located."
  }
}

Write-Output "LS_BIN=$lsPath"
Write-Output "AGY_BIN=$agyPath"
