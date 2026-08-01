[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

function Stop-WithMessage([string] $Message) {
  Write-Host "Error: $Message" -ForegroundColor Red
  exit 1
}

try {
  if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
    Stop-WithMessage 'Docker was not found. Install Docker Desktop or Docker Engine with Docker Compose v2, then run this launcher again.'
  }

  $ErrorActionPreference = 'Continue'
  docker info 2>$null | Out-Null
  $dockerInfoExitCode = $LASTEXITCODE
  $ErrorActionPreference = 'Stop'
  if ($dockerInfoExitCode -ne 0) {
    Stop-WithMessage 'Docker is not running. Start Docker Desktop or the Docker daemon, then run this launcher again.'
  }

  $ErrorActionPreference = 'Continue'
  $composeVersion = docker compose version --short 2>$null
  $composeVersionExitCode = $LASTEXITCODE
  $ErrorActionPreference = 'Stop'
  if ($composeVersionExitCode -ne 0 -or [string]::IsNullOrWhiteSpace(($composeVersion -join ' '))) {
    Stop-WithMessage 'Docker Compose v2 was not found. Install or enable the Docker Compose CLI plugin, then run this launcher again.'
  }

  if (-not (Test-Path -LiteralPath '.env' -PathType Leaf)) {
    Write-Host 'Optional Tiingo configuration'
    Write-Host 'Press Enter to use offline deterministic demo data.'
    $secureTiingoKey = Read-Host 'Tiingo API key (optional; input hidden)' -AsSecureString
    $tiingoKeyPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureTiingoKey)
    try {
      $tiingoKey = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($tiingoKeyPointer)
    } finally {
      [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($tiingoKeyPointer)
    }
    @(
      '# Optional Docker launch configuration. This file is ignored by Git.'
      "TIINGO_API_KEY=$tiingoKey"
      'TIINGO_SCHEDULER_ENABLED=false'
    ) | Set-Content -LiteralPath '.env' -Encoding utf8
    Write-Host 'Saved local Docker configuration in .env.'
  }

  $ErrorActionPreference = 'Continue'
  $composeOutput = docker compose up --build --detach 2>&1
  $composeExitCode = $LASTEXITCODE
  $ErrorActionPreference = 'Stop'
  $composeOutput | ForEach-Object { Write-Host $_ }
  if ($composeExitCode -ne 0) {
    Stop-WithMessage 'Docker Compose could not start the app. Review the error above or run: docker compose logs'
  }

  $deadline = (Get-Date).AddSeconds(90)
  do {
    try {
      $response = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:3000/api/health' -TimeoutSec 3
      if ($response.StatusCode -eq 200) {
        Write-Host ''
        Write-Host 'Trading Lab is running at http://localhost:3000' -ForegroundColor Green
        Write-Host 'Stop it with: docker compose down'
        exit 0
      }
    } catch {
      # The containers may still be building or waiting for the API healthcheck.
    }
    Start-Sleep -Seconds 2
  } while ((Get-Date) -lt $deadline)

  docker compose ps 2>&1 | ForEach-Object { Write-Host $_ }
  Stop-WithMessage 'The containers started but the app did not become ready within 90 seconds. Review: docker compose logs'
} catch {
  Stop-WithMessage $_.Exception.Message
}
