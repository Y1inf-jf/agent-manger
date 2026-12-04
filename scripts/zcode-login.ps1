param(
  [string]$Provider = "bigmodel"
)

$ErrorActionPreference = "Stop"

$cliHome = Join-Path $env:USERPROFILE ".zcode-cli-home"
if (-not (Test-Path -LiteralPath $cliHome)) {
  New-Item -ItemType Directory -Path $cliHome -Force | Out-Null
}

$secretFile = Join-Path $cliHome "credential-secret"
if (-not (Test-Path -LiteralPath $secretFile)) {
  $bytes = New-Object byte[] 32
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try {
    $rng.GetBytes($bytes)
  } finally {
    $rng.Dispose()
  }
  $hex = ([System.BitConverter]::ToString($bytes) -replace "-", "").ToLowerInvariant()
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($secretFile, $hex, $utf8NoBom)
}

$runtimeProviderDir = Join-Path $env:USERPROFILE ".zcode\v2\runtime\provider"
$builtinConfig = $null
if (Test-Path -LiteralPath $runtimeProviderDir) {
  $latest = Get-ChildItem -Path $runtimeProviderDir -Filter "zcode-builtin.json" -Recurse -File -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending |
    Select-Object -First 1
  if ($latest) {
    $builtinConfig = $latest.FullName
  }
}

if (-not $builtinConfig) {
  $builtinConfig = "D:\tools\ZCode\resources\config\provider\zcode-builtin.json"
}

$env:ZCODE_DATA_BASE_DIR = $cliHome
$env:ZCODE_CREDENTIAL_SECRET_FILE = $secretFile
$env:ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = $builtinConfig

Write-Host "已就绪独立 CLI 凭据目录（不改动桌面端配置）：$cliHome" -ForegroundColor Cyan
Write-Host "正在启动 zcode login $Provider ..." -ForegroundColor Green

zcode login $Provider
