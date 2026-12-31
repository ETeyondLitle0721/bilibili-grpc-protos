<#
.SYNOPSIS
    使用 HTTP Range 多线程分片下载 APK 到当前目录的 bilibili.apk。
#>
param(
    [string]$Url = "https://dl.hdslb.com/mobile/latest/android64/iBiliPlayer-bili.apk",
    [string]$OutFile = (Join-Path (Get-Location) "bilibili.apk"),
    [int]$Threads = 8,
    [int]$TimeoutSec = 60
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

Add-Type -AssemblyName System.Net.Http

$handler = [System.Net.Http.HttpClientHandler]::new()
$handler.AllowAutoRedirect = $true
$handler.AutomaticDecompression = [System.Net.DecompressionMethods]::None

$client = [System.Net.Http.HttpClient]::new($handler)
$client.Timeout = [TimeSpan]::FromSeconds($TimeoutSec)
$client.DefaultRequestHeaders.UserAgent.ParseAdd("Mozilla/5.0 (Windows NT 10.0; Win64; x64) PowerShellDownloader/1.0")

function Download-SingleThread {
    param([string]$DownloadUrl, [string]$Destination)

    Write-Host "回退为单线程下载..." -ForegroundColor Yellow
    $resp = $client.GetAsync($DownloadUrl, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
    $resp.EnsureSuccessStatusCode() | Out-Null

    $total = $resp.Content.Headers.ContentLength
    $inStream = $resp.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
    $outStream = [System.IO.File]::Open($Destination, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)

    try {
        $buffer = New-Object byte[] 262144
        [long]$downloaded = 0
        while (($read = $inStream.Read($buffer, 0, $buffer.Length)) -gt 0) {
            $outStream.Write($buffer, 0, $read)
            $downloaded += $read
            if ($total -and $total -gt 0) {
                $pct = [math]::Round(($downloaded * 100.0) / $total, 1)
                Write-Progress -Activity "下载 bilibili.apk" -Status "$pct% ($([math]::Round($downloaded/1MB,2)) / $([math]::Round($total/1MB,2)) MB)" -PercentComplete ([math]::Min(100, $pct))
            }
        }
    }
    finally {
        $outStream.Dispose()
        $inStream.Dispose()
        $resp.Dispose()
        Write-Progress -Activity "下载 bilibili.apk" -Completed
    }
}

$tempDir = $null
$pool = $null
$jobs = @()

try {
    # 1. 探测文件大小与 Range 支持
    $totalSize = $null
    $acceptRanges = $false

    try {
        $headReq = [System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::Head, $Url)
        $headResp = $client.SendAsync($headReq, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
        if ($headResp.IsSuccessStatusCode) {
            $totalSize = $headResp.Content.Headers.ContentLength
            if ($headResp.Headers.Contains("Accept-Ranges")) {
                $acceptRanges = ($headResp.Headers.GetValues("Accept-Ranges") -contains "bytes")
            }
        }
        $headResp.Dispose()
    }
    catch {
    }

    if (-not $totalSize -or -not $acceptRanges) {
        $probeReq = [System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::Get, $Url)
        $probeReq.Headers.Range = [System.Net.Http.Headers.RangeHeaderValue]::new(0, 0)
        $probeResp = $client.SendAsync($probeReq, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
        if ($probeResp.StatusCode -eq [System.Net.Http.HttpStatusCode]::PartialContent) {
            $acceptRanges = $true
            if ($probeResp.Content.Headers.ContentRange -and $probeResp.Content.Headers.ContentRange.HasLength) {
                $totalSize = $probeResp.Content.Headers.ContentRange.Length
            }
        }
        elseif ($probeResp.IsSuccessStatusCode -and -not $totalSize) {
            $totalSize = $probeResp.Content.Headers.ContentLength
        }
        $probeResp.Dispose()
    }

    if (-not $acceptRanges -or -not $totalSize -or $totalSize -le 1MB -or $Threads -le 1) {
        Download-SingleThread -DownloadUrl $Url -Destination $OutFile
        Write-Host "下载完成: $OutFile" -ForegroundColor Green
        exit 0
    }

    # 2. 计算分片区间
    $partCount = [math]::Min($Threads, [int][math]::Ceiling($totalSize / 1MB))
    $chunkSize = [long][math]::Ceiling($totalSize / [double]$partCount)
    $tempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("bilibili_dl_" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path $tempDir -Force | Out-Null

    Write-Host ("文件大小: {0:N2} MB | 线程数: {1}" -f ($totalSize / 1MB), $partCount) -ForegroundColor Cyan

    $ranges = [System.Collections.Generic.List[PSObject]]::new()
    for ($i = 0; $i -lt $partCount; $i++) {
        [long]$start = $i * $chunkSize
        [long]$end = [math]::Min($totalSize - 1, ($start + $chunkSize - 1))
        if ($start -le $end) {
            $ranges.Add([PSCustomObject]@{
                Index    = $i
                Start    = $start
                End      = $end
                PartFile = (Join-Path $tempDir "part_$i.bin")
            })
        }
    }

    # 3. 并发下载各分片
    $pool = [runspacefactory]::CreateRunspacePool(1, $partCount)
    $pool.Open()

    $jobList = [System.Collections.Generic.List[PSObject]]::new()
    foreach ($r in $ranges) {
        $ps = [powershell]::Create()
        $ps.RunspacePool = $pool
        [void]$ps.AddScript({
            param($DownloadUrl, $Start, $End, $PartFile, $Timeout)
            Add-Type -AssemblyName System.Net.Http
            $h = [System.Net.Http.HttpClientHandler]::new()
            $h.AllowAutoRedirect = $true
            $c = [System.Net.Http.HttpClient]::new($h)
            $c.Timeout = [TimeSpan]::FromSeconds($Timeout)
            $c.DefaultRequestHeaders.UserAgent.ParseAdd("Mozilla/5.0 (Windows NT 10.0; Win64; x64) PowerShellDownloader/1.0")

            $req = [System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::Get, $DownloadUrl)
            $req.Headers.Range = [System.Net.Http.Headers.RangeHeaderValue]::new($Start, $End)

            $resp = $c.SendAsync($req, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
            if ([int]$resp.StatusCode -ne 206) {
                throw "分片 $Start-$End 未返回 206 (实际: $($resp.StatusCode))"
            }

            $inStream = $resp.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
            $outStream = [System.IO.File]::Open($PartFile, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
            try {
                $buf = New-Object byte[] 262144
                while (($n = $inStream.Read($buf, 0, $buf.Length)) -gt 0) {
                    $outStream.Write($buf, 0, $n)
                }
            }
            finally {
                $outStream.Dispose()
                $inStream.Dispose()
                $resp.Dispose()
                $c.Dispose()
                $h.Dispose()
            }
        }).AddArgument($Url).AddArgument($r.Start).AddArgument($r.End).AddArgument($r.PartFile).AddArgument($TimeoutSec)

        $jobList.Add([PSCustomObject]@{
            Range  = $r
            PS     = $ps
            Handle = $ps.BeginInvoke()
        })
    }
    $jobs = $jobList.ToArray()

    # 4. 轮询总进度（含平均速度与 ETA 计算）
    $totalJobs = $jobs.Length
    $sw = [System.Diagnostics.Stopwatch]::StartNew()

    while ($true) {
        $doneCount = $jobs.Where({ $_.Handle.IsCompleted }).Count
        [long]$currentBytes = 0
        foreach ($r in $ranges) {
            if (Test-Path -LiteralPath $r.PartFile) {
                $currentBytes += (Get-Item -LiteralPath $r.PartFile).Length
            }
        }

        $pct = [math]::Min(100, [math]::Round(($currentBytes * 100.0) / $totalSize, 1))
        $elapsedSec = $sw.Elapsed.TotalSeconds

        if ($elapsedSec -ge 1 -and $currentBytes -gt 0 -and $currentBytes -lt $totalSize) {
            $speedMBps = ($currentBytes / 1MB) / $elapsedSec
            $remainingBytes = [math]::Max(0, $totalSize - $currentBytes)
            $etaSec = [int][math]::Ceiling($remainingBytes / ($currentBytes / $elapsedSec))
            $lastEtaSec = $etaSec
            $etaText = [TimeSpan]::FromSeconds($etaSec).ToString("mm\:ss")
            $status = ("已完成 {0}/{1} 分片 ({2}%) | {3:N2} MB/s | ETA {4}" -f $doneCount, $totalJobs, $pct, $speedMBps, $etaText)
            Write-Progress -Activity "多线程下载 bilibili.apk" -Status $status -PercentComplete $pct -SecondsRemaining $etaSec
        }
        else {
            $status = ("已完成 {0}/{1} 分片 ({2}%) | ETA 计算中..." -f $doneCount, $totalJobs, $pct)
            Write-Progress -Activity "多线程下载 bilibili.apk" -Status $status -PercentComplete $pct
        }

        if ($doneCount -eq $totalJobs) { break }
        Start-Sleep -Milliseconds 300
    }
    $sw.Stop()
    Write-Progress -Activity "多线程下载 bilibili.apk" -Completed

    # 检查任务异常并回收
    foreach ($j in $jobs) {
        try {
            $j.PS.EndInvoke($j.Handle) | Out-Null
            if ($j.PS.Streams.Error.Count -gt 0) {
                throw ($j.PS.Streams.Error[0].Exception)
            }
        }
        finally {
            $j.PS.Dispose()
        }
    }

    # 5. 按顺序合并分片到 bilibili.apk
    Write-Host "正在合并分片..." -ForegroundColor Cyan
    $finalStream = [System.IO.File]::Open($OutFile, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
    try {
        $buf = New-Object byte[] 1048576
        foreach ($r in ($ranges | Sort-Object Index)) {
            $partStream = [System.IO.File]::OpenRead($r.PartFile)
            try {
                while (($n = $partStream.Read($buf, 0, $buf.Length)) -gt 0) {
                    $finalStream.Write($buf, 0, $n)
                }
            }
            finally {
                $partStream.Dispose()
            }
        }
    }
    finally {
        $finalStream.Dispose()
    }

    # 6. 校验大小并清理临时目录
    $actualSize = (Get-Item -LiteralPath $OutFile).Length
    if ($actualSize -ne $totalSize) {
        throw "文件大小不匹配：期望 $totalSize 字节，实际 $actualSize 字节"
    }

    Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host ("下载完成: {0} ({1:N2} MB)" -f $OutFile, ($actualSize / 1MB)) -ForegroundColor Green
}
finally {
    if ($pool) {
        $pool.Close()
        $pool.Dispose()
    }
    $client.Dispose()
    $handler.Dispose()
}