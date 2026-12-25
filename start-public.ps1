# 生命树 · 一键公网演示
# 双击同目录的 start-public.cmd 运行即可
# 会做三件事：起后端（连云端 Supabase）→ 建公网 https 隧道 → 把地址复制到剪贴板并打开浏览器

$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $MyInvocation.MyCommand.Definition
$server = Join-Path $root 'server'
$cloudflared = Join-Path $root 'tools\cloudflared.exe'

Write-Host ''
Write-Host '  生命树 · 公网演示' -ForegroundColor Green
Write-Host '  ----------------------------------------' -ForegroundColor DarkGray

# --- 找 node ---
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node -or -not (Test-Path $node)) {
  $cand = 'C:\Users\宋嘉欣\AppData\Local\Doubao\User Data\sandbox_runtime\bases\443d029cf52a32ab98529bf54f395ce1\node\node.exe'
  if (Test-Path $cand) { $node = $cand }
}
if (-not $node) {
  Write-Host '  没找到 node。请确认已安装 Node.js。' -ForegroundColor Red
  Read-Host '  按回车退出'
  exit 1
}

if (-not (Test-Path $cloudflared)) {
  Write-Host '  缺少 tools\cloudflared.exe' -ForegroundColor Red
  Read-Host '  按回车退出'
  exit 1
}

# --- 1. 起后端 ---
Write-Host '  [1/3] 启动后端（连接云端数据库）...' -ForegroundColor Cyan
$apiRunning = $false
try {
  $h = Invoke-RestMethod 'http://127.0.0.1:8787/api/health' -TimeoutSec 2
  if ($h.ok) { $apiRunning = $true; Write-Host '        后端已经在跑，直接复用' -ForegroundColor DarkGray }
} catch { }

if (-not $apiRunning) {
  $api = Start-Process -FilePath $node -ArgumentList 'scripts/dev.mjs' -WorkingDirectory $server -PassThru -WindowStyle Minimized
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Milliseconds 500
    try {
      $h = Invoke-RestMethod 'http://127.0.0.1:8787/api/health' -TimeoutSec 2
      if ($h.ok) { break }
    } catch { }
  }
  if (-not $h.ok) {
    Write-Host '        后端没起来。请单独运行 server\npm run dev 看报错。' -ForegroundColor Red
    Read-Host '  按回车退出'
    exit 1
  }
}
Write-Host ('        后端正常  db=' + $h.db + '  schema=' + $h.schema) -ForegroundColor DarkGray

# --- 2. 建隧道 ---
Write-Host '  [2/3] 建立公网隧道（约 5-15 秒）...' -ForegroundColor Cyan
$log = Join-Path $env:TEMP ('lifetree-tunnel-' + [guid]::NewGuid().ToString('N') + '.log')
$cf = Start-Process -FilePath $cloudflared -ArgumentList 'tunnel', '--url', 'http://localhost:8787', '--no-autoupdate' -PassThru -WindowStyle Hidden -RedirectStandardError $log -RedirectStandardOutput ($log + '.out')

$url = $null
for ($i = 0; $i -lt 120; $i++) {
  Start-Sleep -Milliseconds 500
  if (Test-Path $log) {
    $txt = Get-Content -LiteralPath $log -Raw -ErrorAction SilentlyContinue
    if ($txt -match 'https://[a-z0-9][a-z0-9-]*\.trycloudflare\.com') {
      $url = $matches[0]
      break
    }
  }
}

if (-not $url) {
  Write-Host '        隧道没起来，日志在：' + $log -ForegroundColor Red
  Read-Host '  按回车退出'
  exit 1
}

# --- 3. 验证并打开 ---
Write-Host '  [3/3] 验证公网地址...' -ForegroundColor Cyan
$ok = $false
for ($i = 0; $i -lt 40; $i++) {
  Start-Sleep -Seconds 1
  try {
    $r = Invoke-RestMethod ($url + '/api/health') -TimeoutSec 6
    if ($r.ok) { $ok = $true; break }
  } catch { }
}

Write-Host ''
Write-Host '  ========================================' -ForegroundColor Green
Write-Host ('  公网地址:  ' + $url) -ForegroundColor Yellow
Write-Host '  ========================================' -ForegroundColor Green
if ($ok) { Write-Host '  线上自检通过（/api/health ok）' -ForegroundColor DarkGray }
else { Write-Host '  线上自检没通过，可能还要再等十几秒' -ForegroundColor DarkGray }
Write-Host ''
Write-Host '  这个地址已复制到剪贴板，手机连任何网络都能打开。' -ForegroundColor Gray
Write-Host '  电脑上也可以用 http://localhost:8787 （更快，加密功能同样可用）。' -ForegroundColor Gray
Write-Host ''
Write-Host '  注意：' -ForegroundColor DarkYellow
Write-Host '   · 关掉这个窗口不会停止服务；要停请在任务管理器结束 node 和 cloudflared' -ForegroundColor DarkGray
Write-Host '   · 每次重新运行本脚本，公网地址都会变' -ForegroundColor DarkGray
Write-Host ''

try { Set-Clipboard -Value $url } catch { }
Start-Process $url

Read-Host '  按回车关闭本窗口（服务继续在后台运行）'
