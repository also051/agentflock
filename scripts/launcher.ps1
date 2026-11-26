<#
  一键启动器：Hub + Bridge（可选嵌入服务）
  用法：
    start.cmd            启动 Hub 与 Bridge，并打开浏览器
    start.cmd stop       停止由本启动器拉起的进程
    start.cmd status     查看当前状态
    start.cmd restart    先停再启

  可加参数（在 cmd 里传给本脚本）：
    -Embedding           同时启动嵌入服务（npm run embedding，需要本机装好 llama.cpp 与模型）
    -NoBrowser           不自动打开浏览器
    -Port 9000           指定端口（默认 8787）
    -BridgeName "工作站"  Bridge 显示名（默认「我的电脑」）
#>
[CmdletBinding()]
param(
  [ValidateSet('start', 'stop', 'restart', 'status')]
  [string]$Action = 'start',
  [int]$Port = 8787,
  [switch]$Embedding,
  [switch]$NoBrowser,
  [string]$BridgeName = '我的电脑'
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$PidFile = Join-Path $Root 'data\launcher-pids.json'

function Info($m) { Write-Host $m -ForegroundColor Cyan }
function Ok($m) { Write-Host $m -ForegroundColor Green }
function Warn($m) { Write-Host $m -ForegroundColor Yellow }
function Err($m) { Write-Host $m -ForegroundColor Red }

function Pause-Exit([int]$code = 0) {
  Write-Host ''
  Read-Host '按回车关闭窗口' | Out-Null
  exit $code
}

function Test-Hub {
  try {
    $r = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 3
    return [bool]$r.ok
  } catch {
    return $false
  }
}

function Get-HubBridges {
  try { return @(Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/bridges" -TimeoutSec 5) } catch { return @() }
}

function Get-SavedPids {
  if (-not (Test-Path -LiteralPath $PidFile)) { return @() }
  try { return @(Get-Content -LiteralPath $PidFile -Raw | ConvertFrom-Json) } catch { return @() }
}

function Save-Pids($items) {
  $dir = Split-Path -Parent $PidFile
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  $items | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $PidFile -Encoding UTF8
}

function Start-Console([string]$title, [string]$command) {
  # cmd /k 让窗口留在原地显示日志；子进程继承本进程的环境变量
  return Start-Process -FilePath 'cmd.exe' -ArgumentList '/k', "title $title && $command" -WorkingDirectory $Root -PassThru
}

function Get-TokenFromFile {
  $file = Join-Path $Root 'data\bridge-token.txt'
  if (-not (Test-Path -LiteralPath $file)) { return $null }
  $t = (Get-Content -LiteralPath $file -Raw).Trim()
  if ($t.Length -ge 32) { return $t }
  return $null
}

# ---------------- 环境准备 ----------------
# kscc 会把 CLAUDE_CONFIG_DIR 指到 ~\.kscc，导致 Claude Code 读不到 ~\.claude 里的第三方配置
if ($env:CLAUDE_CONFIG_DIR) {
  Warn "已清除本启动器进程里的 CLAUDE_CONFIG_DIR=$env:CLAUDE_CONFIG_DIR（否则 Claude Code 会去该目录找配置）"
  Remove-Item Env:CLAUDE_CONFIG_DIR -ErrorAction SilentlyContinue
}
$machineScoped = [Environment]::GetEnvironmentVariable('CLAUDE_CONFIG_DIR', 'User')
if ($machineScoped) {
  Warn "注意：用户环境变量里仍有 CLAUDE_CONFIG_DIR=$machineScoped"
  Warn '      本启动器已绕过它，但你在别的终端里直接跑 claude 仍会踩坑。彻底清掉：'
  Warn "      [Environment]::SetEnvironmentVariable('CLAUDE_CONFIG_DIR', `$null, 'User')"
}

$env:PORT = "$Port"

# ---------------- stop ----------------
function Invoke-Stop {
  $saved = Get-SavedPids
  $killed = 0
  foreach ($item in $saved) {
    if (-not $item.pid) { continue }
    if (Get-Process -Id $item.pid -ErrorAction SilentlyContinue) {
      & taskkill /PID $item.pid /T /F 2>$null | Out-Null
      $killed++
      Ok ("已停止 {0}（pid {1}）" -f $item.name, $item.pid)
    }
  }
  # 兜底：窗口被手动关掉但 node 还在
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object {
      $_.CommandLine -and $_.CommandLine.Contains($Root) -and
      ($_.CommandLine -match 'server[\\/]index\.ts|bridge[\\/]cli\.ts|start-embedding')
    } |
    ForEach-Object {
      & taskkill /PID $_.ProcessId /T /F 2>$null | Out-Null
      $killed++
      Ok ("已停止残留进程 pid {0}" -f $_.ProcessId)
    }
  if (Test-Path -LiteralPath $PidFile) { Remove-Item -LiteralPath $PidFile -Force }
  if ($killed -eq 0) { Warn '没有发现由本启动器拉起的进程' } else { Ok "共停止 $killed 个进程" }
}

# ---------------- status ----------------
function Invoke-Status {
  Info "Hub  http://localhost:$Port"
  if (Test-Hub) {
    Ok '  Hub：运行中'
    $bridges = Get-HubBridges
    if ($bridges.Count -eq 0) { Warn '  没有 Bridge 记录' }
    foreach ($b in $bridges) {
      if ($b.online) { Ok ("  Bridge「{0}」在线（末四位 {1}）" -f $b.name, $b.last4) }
      else { Warn ("  Bridge「{0}」离线（末四位 {1}）" -f $b.name, $b.last4) }
    }
  } else {
    Warn '  Hub：未运行'
  }

  $saved = Get-SavedPids
  if ($saved.Count -eq 0) { Warn '启动器：没有记录在案的子进程' }
  foreach ($item in $saved) {
    $alive = [bool](Get-Process -Id $item.pid -ErrorAction SilentlyContinue)
    if ($alive) { Ok ("  窗口「{0}」仍在（pid {1}）" -f $item.name, $item.pid) }
    else { Warn ("  窗口「{0}」已退出（pid {1}）" -f $item.name, $item.pid) }
  }

  $embed = Get-NetTCPConnection -State Listen -LocalPort 8081 -ErrorAction SilentlyContinue
  if ($embed) { Ok '  嵌入服务：8081 在监听' } else { Warn '  嵌入服务：未运行（语义召回降级为关键词）' }
}

# ---------------- start ----------------
function Invoke-Start {
  Write-Host ''
  Info '========== Agent 群 启动器 =========='
  Info "项目目录：$Root"
  Info "端口：$Port   Bridge 名称：$BridgeName"
  Write-Host ''

  foreach ($cmd in 'node', 'npm') {
    if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) {
      Err "找不到 $cmd，请先安装 Node.js 24+ 并确保在 PATH 里"
      Pause-Exit 1
    }
  }

  $started = @()

  if (Test-Hub) {
    Ok 'Hub 已在运行，跳过启动'
  } else {
    Info '启动 Hub…'
    $p = Start-Console 'Agent Group Hub' 'npm start'
    $started += [pscustomobject]@{ name = 'Hub'; pid = $p.Id }

    Info '等待 Hub 就绪（最长 90 秒）…'
    $deadline = (Get-Date).AddSeconds(90)
    $up = $false
    while ((Get-Date) -lt $deadline) {
      if (Test-Hub) { $up = $true; break }
      Start-Sleep -Milliseconds 1200
    }
    if (-not $up) {
      Err 'Hub 启动超时。请看「Agent Group Hub」窗口里的报错；常见原因：端口被占用、Node 版本过低、data 目录不可写。'
      Pause-Exit 1
    }
    Ok 'Hub 已就绪'
  }

  # ---- Token ----
  $token = Get-TokenFromFile
  if (-not $token) {
    Warn '没有找到 data\bridge-token.txt'
    $bridges = Get-HubBridges
    if ($bridges.Count -ge 1) {
      $b = $bridges[0]
      $ans = Read-Host ("用现有 Bridge「{0}」轮换一个新 Token 并保存到 data\bridge-token.txt？（旧 Token 立即失效）[Y/n]" -f $b.name)
      if ($ans -eq '' -or $ans -match '^[Yy]') {
        try {
          $rot = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$Port/api/bridges/$($b.id)/rotate" -TimeoutSec 10
          $token = $rot.token
          [System.IO.File]::WriteAllText((Join-Path $Root 'data\bridge-token.txt'), $token, (New-Object System.Text.UTF8Encoding($false)))
          Ok '已生成并保存新 Token'
        } catch {
          Err "轮换失败：$($_.Exception.Message)"
        }
      }
    }
    if (-not $token) {
      Write-Host ''
      Info '请打开 设置 → 连接，复制 Bridge 启动命令里的 Token（或先点「轮换」再复制）'
      $token = (Read-Host 'Bridge Token').Trim()
    }
    if (-not $token) { Err '没有 Token，Bridge 无法启动'; Pause-Exit 1 }
  }

  # ---- Bridge ----
  Info '启动 Bridge…'
  # 用环境变量传令牌，避免把 Token 显示在窗口标题和命令行里
  $env:AGENT_HUB = "http://127.0.0.1:$Port"
  $env:AGENT_BRIDGE_TOKEN = $token
  $p = Start-Console 'Agent Group Bridge' ("npm run bridge -- --name `"$BridgeName`"")
  $started += [pscustomobject]@{ name = 'Bridge'; pid = $p.Id }

  Info '等待 Bridge 连上 Hub（最长 30 秒）…'
  $deadline = (Get-Date).AddSeconds(30)
  $online = $false
  while ((Get-Date) -lt $deadline) {
    $bridges = Get-HubBridges
    if (@($bridges | Where-Object { $_.online }).Count -ge 1) { $online = $true; break }
    Start-Sleep -Milliseconds 1000
  }
  if ($online) { Ok 'Bridge 已连接' }
  else { Warn 'Bridge 还没连上。看「Agent Group Bridge」窗口：常见原因是 Token 不匹配或 Hub 地址不可达。' }

  # ---- 嵌入服务（可选） ----
  if ($Embedding) {
    Info '启动嵌入服务…'
    $p = Start-Console 'Agent Group Embedding' 'npm run embedding'
    $started += [pscustomobject]@{ name = 'Embedding'; pid = $p.Id }
    Warn '嵌入服务需要本机已装好 llama.cpp 与嵌入模型，否则该窗口会报错退出（不影响聊天）。'
  }

  Save-Pids $started

  if (-not $NoBrowser) {
    try { Start-Process "http://localhost:$Port" | Out-Null; Ok "已在浏览器打开 http://localhost:$Port" } catch { Warn '打开浏览器失败，请手动访问上面的地址' }
  }

  Write-Host ''
  Ok '========== 启动完成 =========='
  Info '关闭窗口 = 停掉对应进程；也可以运行 start.cmd stop 一次性停止，start.cmd status 查看状态。'
  Info ('手机访问：tailscale serve --bg ' + $Port + '，然后用 https://<机器名>.<tailnet>.ts.net')
}

# ---------------- 调度 ----------------
try {
  switch ($Action) {
    'start' { Invoke-Start }
    'stop' { Invoke-Stop }
    'status' { Invoke-Status }
    'restart' { Invoke-Stop; Start-Sleep -Seconds 2; Invoke-Start }
  }
} catch {
  Err "执行失败：$($_.Exception.Message)"
  Pause-Exit 1
}

if ($Action -in @('stop', 'status')) { Write-Host '' }
