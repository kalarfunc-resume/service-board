# 事件总线投递脚本（运维 / 其他脚本用）：往 stream 里塞一条事件，看返回的消息 ID。
#
# 用法（推荐 -Fields，避免 PowerShell 传 JSON 时吞引号）：
#   .\scripts\bus\bus-publish.ps1 -Stream notify.events -Key invoice:1234 -Fields @{ service='invoice'; type='done' }
#   .\scripts\bus\bus-publish.ps1 -Stream task.events -File .\payload.json
#   .\scripts\bus\bus-publish.ps1 -Stream task.events -Json '{"a":1}'      # 简单结构可用，注意引号
#
# 退出码：0 = 已入队；1 = 投递失败（原因打在屏幕与 stderr）。
param(
    [Parameter(Mandatory = $true)][string]$Stream,
    [string]$Key = '',
    [string]$Json = '',
    [string]$File = '',
    [hashtable]$Fields,
    [string]$BaseUrl = 'http://127.0.0.1:9000'
)

$ErrorActionPreference = 'Stop'

if ($Fields) {
    # PowerShell 原生哈希表：字段值不会被命令行引号规则破坏，是这里最稳的写法
    $payload = $Fields
} elseif ($File) {
    if (-not (Test-Path -LiteralPath $File)) { throw "找不到文件：$File" }
    $Json = Get-Content -LiteralPath $File -Raw -Encoding UTF8
    try {
        $payload = $Json | ConvertFrom-Json
    } catch {
        throw "文件内容不是合法 JSON：$($_.Exception.Message)"
    }
} elseif ($Json) {
    try {
        $payload = $Json | ConvertFrom-Json
    } catch {
        throw "事件内容不是合法 JSON（$($_.Exception.Message)）。PowerShell 传 JSON 容易被吞掉双引号，建议改用 -Fields @{k='v'} 或 -File payload.json"
    }
} else {
    throw '需要 -Fields / -File / -Json 之一提供事件内容'
}

$body = @{ stream = $Stream; key = $Key; payload = $payload } | ConvertTo-Json -Depth 32 -Compress
$bytes = [Text.Encoding]::UTF8.GetBytes($body)

try {
    $result = Invoke-RestMethod -Uri "$BaseUrl/api/bus/events" -Method Post -Body $bytes `
        -ContentType 'application/json; charset=utf-8' -TimeoutSec 5
    Write-Host ("ok stream={0} id={1}" -f $result.stream, $result.id)
} catch {
    $detail = $_.Exception.Message
    if ($_.ErrorDetails -and $_.ErrorDetails.Message) { $detail = $_.ErrorDetails.Message }
    Write-Host ("FAIL {0}" -f $detail)
    exit 1
}
