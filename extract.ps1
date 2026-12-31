param(
    [string]$ApkPath = ".\bilibili.apk",
    [string]$BaksmaliJar = ".\baksmali.jar",
    [string]$OutRoot = ".\out_bapis",
    [string]$SevenZip = "7z"
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

# 1. 解析 7z 可执行文件路径
if (-not (Get-Command $SevenZip -ErrorAction SilentlyContinue)) {
    $candidates = @(
        "C:\Program Files\7-Zip\7z.exe",
        "C:\Program Files (x86)\7-Zip\7z.exe"
    )
    $found = $candidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    if (-not $found) {
        throw "未找到 7z，请安装 7-Zip 或通过 -SevenZip 指定 7z.exe 路径。"
    }
    $SevenZip = $found
}

if (-not (Test-Path -LiteralPath $ApkPath)) {
    throw "未找到 APK 文件: $ApkPath"
}
if (-not (Test-Path -LiteralPath $BaksmaliJar)) {
    throw "未找到 baksmali.jar: $BaksmaliJar"
}

New-Item -ItemType Directory -Force -Path $OutRoot | Out-Null

# 存放从 APK 解压出来的 classes*.dex
$dexTmpDir = Join-Path (Get-Location) ("_tmp_dex_" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $dexTmpDir | Out-Null

try {
    Write-Host "正在使用 7z 提取 classes*.dex ..." -ForegroundColor Cyan
    & $SevenZip x $ApkPath "classes*.dex" ("-o" + $dexTmpDir) -aoa -y | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "7z 解压失败（退出码: $LASTEXITCODE）"
    }

    $dexFiles = Get-ChildItem -Path $dexTmpDir -Filter "classes*.dex" | Sort-Object Name
    if (-not $dexFiles -or @($dexFiles).Count -eq 0) {
        throw "APK 中未找到 classes*.dex"
    }

    # 2. 遍历所有 classes*.dex
    foreach ($dex in $dexFiles) {
        Write-Host "扫描中: $($dex.Name) ..." -NoNewline

        # 快速列出类名，检查是否包含 Lcom/bapis/
        $classesOutput = & java -jar $BaksmaliJar list classes $dex.FullName
        $hasBapis = ($classesOutput | Select-String -SimpleMatch -Quiet "Lcom/bapis/")

        if ($hasBapis) {
            Write-Host " [命中! 开始提取]" -ForegroundColor Green
            $tmpDir = Join-Path (Get-Location) ("_tmp_" + $dex.BaseName + "_" + [guid]::NewGuid().ToString("N"))

            try {
                & java -jar $BaksmaliJar d $dex.FullName -o $tmpDir
                if ($LASTEXITCODE -ne 0) {
                    throw "baksmali 反汇编失败: $($dex.Name)"
                }

                $src = Join-Path $tmpDir "com\bapis"
                if (Test-Path -LiteralPath $src) {
                    Copy-Item -Path (Join-Path $src "*") -Destination $OutRoot -Recurse -Force
                }
            }
            finally {
                if (Test-Path -LiteralPath $tmpDir) {
                    Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
                }
            }
        }
        else {
            Write-Host " [跳过]" -ForegroundColor DarkGray
        }
    }

    Write-Host "全部完成！结果已输出到: $(Resolve-Path $OutRoot)" -ForegroundColor Cyan
}
finally {
    if (Test-Path -LiteralPath $dexTmpDir) {
        Remove-Item -LiteralPath $dexTmpDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}