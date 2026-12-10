# 자동 업데이트 스모크 시험 (Windows 러너, release.yml 에서 감시 타이머 아래 별도 프로세스로 실행)
# 실제 설치판 흐름: 설치 → 런처(CamCue.cmd)로 실행 → 가짜 GitHub 가 같은 설치 파일을 "새 버전"으로 제공
# → /api/update/install → 서버가 받고 확인 → 설치 프로그램 실행 → update-stop 으로 서버 종료 → 파일 교체 → 런처 재실행 → 결과 성공
# 러너는 관리자 계정이라 Windows 권한 확인(UAC) 창 단계는 시험하지 못함 (실제 PC 에서 확인 필요)
param([Parameter(Mandatory = $true)][string]$Version)
$ErrorActionPreference = 'Stop'
$v = $Version
function Step([string]$what) { Write-Host "[$(Get-Date -Format 'HH:mm:ss')] == $what" }
$setup = (Resolve-Path "release\CamCue-Setup-v$v-win-x64.exe").Path
$dir = Join-Path $env:ProgramFiles 'CamCue'
$base = 'http://127.0.0.1:3457'
# 러너는 권한 확인 창을 띄울 수 없는 환경 — 창 자체는 이 시험으로 확인되지 않는다 (기록만)
$uac = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System' -ErrorAction SilentlyContinue
$elevated = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
Write-Host "UAC(EnableLUA)=$($uac.EnableLUA) ConsentPromptBehaviorAdmin=$($uac.ConsentPromptBehaviorAdmin) 관리자권한실행=$elevated"
function Get-CamCueLeftovers {
  # 다시 켜진 런처(cmd.exe /c CamCue.cmd)·설치 프로그램 — 남으면 러너가 단계를 끝내지 못할 수 있음
  @(Get-CimInstance Win32_Process | Where-Object {
      ($_.Name -eq 'cmd.exe' -and $_.CommandLine -like '*CamCue.cmd*') -or $_.Name -like 'CamCue-Setup*' -or ($_.Name -like '*.tmp' -and $_.CommandLine -like '*CamCue*')
    })
}
function Get-CamCueNode { @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.ExecutablePath -like "$dir\*" }) }
function Wait-Until([scriptblock]$cond, [int]$sec, [string]$what) {
  for ($i = 0; $i -lt $sec; $i++) { $r = & $cond; if ($r) { return $r }; Start-Sleep -Seconds 1 }
  throw "시간 초과: $what"
}
function Get-Health { try { Invoke-RestMethod "$base/api/health" -TimeoutSec 3 } catch { $null } }
$fake = $null
try {
  # 1) 처음 설치 (기본 폴더 C:\Program Files\CamCue — 공백 있는 경로)
  Step '첫 설치'
  $p = Start-Process -FilePath $setup -ArgumentList '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', "/LOG=$env:RUNNER_TEMP\install-first.log" -PassThru
  $null = $p.Handle  # 끝난 뒤 ExitCode 를 읽으려면 미리 핸들을 잡아 둠
  if (-not $p.WaitForExit(300000)) { throw '시간 초과: 첫 설치 (5분)' }
  if ($p.ExitCode -ne 0) { Get-Content "$env:RUNNER_TEMP\install-first.log" -Tail 40; throw "첫 설치 실패 (종료 코드 $($p.ExitCode))" }
  if (-not (Test-Path "$dir\unins000.exe")) { throw "제거 프로그램이 없습니다: $dir" }

  Step '가짜 GitHub 시작'
  # 2) 같은 설치 파일을 새 버전으로 내주는 가짜 GitHub
  $fake = Start-Process -FilePath node -ArgumentList 'scripts\fake-update-server.mjs', "`"$setup`"", '47999' -PassThru `
    -RedirectStandardOutput fake.out.log -RedirectStandardError fake.err.log

  Step '설치된 캠큐 실행'
  # 3) 설치된 캠큐를 런처로 실행. 설정 파일로 가짜 GitHub 를 쓰고, 자신을 0.0.1 로 여겨 새 버전을 찾게 함
  #    (결과 판단은 실제 버전 기준. 다시 켜진 서버도 같은 설정 파일을 읽음)
  $data = Join-Path $env:LOCALAPPDATA 'CamCue'
  New-Item -ItemType Directory -Force $data | Out-Null
  "PORT=3457`nSWITCHER=atem`nATEM_HOST=mock`nCAMCUE_UPDATE_API=http://127.0.0.1:47999`nCAMCUE_UPDATE_REPO=test/camcue`nCAMCUE_UPDATE_FAKE_VERSION=0.0.1`n" |
    Set-Content -Encoding utf8 -NoNewline (Join-Path $data 'config.env')
  Remove-Item Env:PORT, Env:CAMCUE_DATA_DIR, Env:CAMCUE_OPEN_BROWSER -ErrorAction SilentlyContinue
  $launcher = Start-Process -FilePath "$dir\CamCue.cmd" -ArgumentList '--after-update' -PassThru
  $null = Wait-Until { Get-Health } 60 '설치된 캠큐 서버 시작'
  $old = Get-CamCueNode
  if ($old.Count -ne 1) { throw "설치 폴더의 node.exe 가 $($old.Count)개" }
  $oldPid = $old[0].ProcessId

  Step '업데이트 확인·시작'
  # 4) 새 버전 확인 → [업데이트]
  $s = Invoke-RestMethod -TimeoutSec 60 -Method Post "$base/api/update/check" -ContentType 'application/json' -Body '{}'
  Write-Host "확인: mode=$($s.mode) latest=$($s.latest.version) canInstall=$($s.canInstall) error=$($s.checkError)"
  if ($s.mode -ne 'installed') { throw "설치판으로 인식하지 못함: $($s.mode)" }
  if ($s.latest.version -ne $v -or -not $s.canInstall) { throw "업데이트를 시작할 수 없음: $($s | ConvertTo-Json -Depth 5 -Compress)" }
  $r = Invoke-RestMethod -TimeoutSec 60 -Method Post "$base/api/update/install" -ContentType 'application/json' -Body '{}'
  Write-Host "설치 시작: phase=$($r.phase)"

  Step '재시작 기다림'
  # 5) 서버가 스스로 종료 → 런처도 끝남 → 새 서버가 다시 켜짐
  $null = Wait-Until { -not (Get-Process -Id $oldPid -ErrorAction SilentlyContinue) } 120 '기존 서버 종료'
  Write-Host '기존 서버 종료됨'
  $null = Wait-Until { $n = Get-CamCueNode; ($n.Count -eq 1 -and $n[0].ProcessId -ne $oldPid) } 120 '새 서버 실행'
  $null = Wait-Until { Get-Health } 60 '새 서버 응답'
  $launcher.Refresh()
  if (-not $launcher.HasExited) { throw '처음 런처(CamCue.cmd)가 끝나지 않았습니다 (재시작 반복 위험)' }
  $u = Invoke-RestMethod -TimeoutSec 30 "$base/api/update"
  Write-Host "결과: $($u.lastResult | ConvertTo-Json -Compress)"
  if (-not $u.lastResult.ok -or $u.lastResult.to -ne $v -or $u.current -ne $v) { throw "업데이트 결과가 성공이 아님: $($u | ConvertTo-Json -Depth 5 -Compress)" }
  if (Test-Path "$dir\update-stop") { throw 'update-stop 파일이 남아 있음' }
  $log = Get-Content "$data\updates\install-v$v.log" -Raw
  if ($log -notmatch 'CamCue update: server stopped') { throw '서버가 스스로 종료하지 않았습니다 (설치 기록 확인)' }
  if ($log -notmatch 'CamCue update: relaunching') { throw '설치 프로그램이 캠큐를 다시 실행하지 않았습니다' }
  $stats = Invoke-RestMethod -TimeoutSec 30 http://127.0.0.1:47999/stats
  if ($stats.downloads -ne 1) { throw "설치 파일을 $($stats.downloads)번 받음" }
  if (Get-ChildItem "$data\updates\*.exe" -ErrorAction SilentlyContinue) { throw '다 쓴 설치 파일이 정리되지 않음' }
  Write-Host "자동 업데이트 스모크 테스트 통과: v$v (PID $oldPid → $((Get-CamCueNode)[0].ProcessId))"
} finally {
  Step '정리'
  Get-CamCueLeftovers | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Get-CamCueNode | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  if ($fake) { Stop-Process -Id $fake.Id -Force -ErrorAction SilentlyContinue }
  Write-Host '--- 설치 기록 (업데이트) ---'
  Get-Content "$env:LOCALAPPDATA\CamCue\updates\install-v$v.log" -ErrorAction SilentlyContinue | Select-String 'CamCue update|Exit code|Installation process|Error' | ForEach-Object { $_.Line }
  Get-Content fake.out.log, fake.err.log -ErrorAction SilentlyContinue
}
