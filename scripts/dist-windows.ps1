# 在 Windows 上打 AgentCollab 的安装包（NSIS 安装程序 + latest.yml）。
# 用法：双击 scripts\dist-windows.bat，或在 PowerShell 里运行
#   powershell -ExecutionPolicy Bypass -File scripts\dist-windows.ps1
# 需要：Node.js 22+（https://nodejs.org）。
# 用量监控的核心程序：项目里已经带了一份交叉编译好的 resources\bin\win32-x64\tokenpulse.exe，没装 Rust 就用它；
# 装了 Rust（https://rustup.rs，MSVC 工具链）的话会在本机重新编译一份。
#
# 这个项目文件夹也被 Linux 虚拟机共用：在这里直接 npm ci 会把 Linux 那边装好的 node_modules 换掉。
# 所以先把源码复制到 %LOCALAPPDATA%\AgentCollab-build（不带 node_modules 等），在那里安装依赖、编译、打包，
# 最后把安装包复制回项目的 release\ 文件夹。
$ErrorActionPreference = 'Stop'
$root = Resolve-Path (Join-Path $PSScriptRoot '..')
$work = Join-Path $env:LOCALAPPDATA 'AgentCollab-build'

function Need($cmd, $hint) {
  if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) {
    Write-Host "找不到 $cmd。$hint" -ForegroundColor Red
    exit 1
  }
}
Need 'node' '请先安装 Node.js 22 或更高版本：https://nodejs.org'
Need 'npm' '请先安装 Node.js（自带 npm）：https://nodejs.org'
$hasCargo = (Get-Command 'cargo' -ErrorAction SilentlyContinue) -or (Test-Path (Join-Path $env:USERPROFILE '.cargo\bin\cargo.exe'))
$prebuilt = Join-Path $root 'resources\bin\win32-x64\tokenpulse.exe'
if (-not $hasCargo -and -not (Test-Path $prebuilt)) {
  Write-Host '没有用量监控的核心程序（resources\bin\win32-x64\tokenpulse.exe），也找不到 cargo。请先安装 Rust：https://rustup.rs' -ForegroundColor Red
  exit 1
}

Write-Host "[1/4] 复制源码到 $work" -ForegroundColor Cyan
New-Item -ItemType Directory -Force -Path $work | Out-Null
# /MIR 镜像（删掉目标里多余的），但保留目标的 node_modules 和 Rust 的编译缓存，下次更快
robocopy $root $work /MIR /NFL /NDL /NJH /NJS /NP `
  /XD node_modules out release dist .vite target .build-tools .claude `
  /XF *.log | Out-Null
if ($LASTEXITCODE -ge 8) { Write-Host "复制失败（robocopy $LASTEXITCODE）" -ForegroundColor Red; exit 1 }
# Linux 的用量监控核心程序不用带
Remove-Item -Recurse -Force (Join-Path $work 'resources\bin\linux-x64') -ErrorAction SilentlyContinue

Push-Location $work
try {
  Write-Host '[2/4] 安装依赖（npm ci）' -ForegroundColor Cyan
  npm ci
  if ($LASTEXITCODE -ne 0) { throw 'npm ci 失败' }

  if ($hasCargo) {
    Write-Host '[3/4] 编译用量监控的核心程序（Rust）' -ForegroundColor Cyan
    npm run build:monitor
    if ($LASTEXITCODE -ne 0) { throw 'build:monitor 失败' }
  } else {
    Write-Host '[3/4] 没装 Rust：用项目里带的 tokenpulse.exe' -ForegroundColor Cyan
  }

  Write-Host '[4/4] 编译并打包（electron-builder）' -ForegroundColor Cyan
  npm run dist:win
  if ($LASTEXITCODE -ne 0) { throw 'dist:win 失败' }

  $out = Join-Path $root 'release'
  New-Item -ItemType Directory -Force -Path $out | Out-Null
  Get-ChildItem (Join-Path $work 'release') -File | Where-Object { $_.Extension -in '.exe', '.yml', '.blockmap' -and $_.Name -ne 'builder-debug.yml' } | ForEach-Object {
    Copy-Item $_.FullName -Destination $out -Force
    Write-Host "  -> release\$($_.Name)"
  }
  Write-Host "完成。安装包在 $out" -ForegroundColor Green
} catch {
  Write-Host "打包失败：$_" -ForegroundColor Red
  exit 1
} finally {
  Pop-Location
}
