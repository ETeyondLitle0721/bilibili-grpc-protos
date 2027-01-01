# bilibili-grpc-protos

用于从 Bilibili Android APK 中提取 `com/bapis` 相关代码，并将其中的 gRPC / Protocol Buffers 结构转换为 `.proto` 定义文件。项目同时提供 Proto 注释导出、XML 注释映射编辑以及注释回填工具。

> **说明**：本仓库提供的是提取和转换工具链。运行流程后生成的 APK、Smali 和 Proto 文件属于本地构建产物，不包含在源码仓库中。

## 功能

- 使用 PowerShell 脚本下载 Bilibili Android APK，支持 HTTP Range 分片并发下载；服务器不支持分片时自动回退为单线程下载。
- 从 APK 中提取 `classes*.dex`，借助 baksmali 反汇编包含 `com/bapis` 类的 DEX 内容。
- 扫描 Smali 文件，将识别到的 protobuf `message`、`enum`、Moss `service` 等结构转换为 Proto3 文件。
- 从 `.proto` 文件中提取声明及已有注释，生成 `comments.xml` 和 `symbols.xml`。
- 根据 XML 映射将注释回填到 Proto 文件，输出到独立目录，不覆盖原始 Proto 文件。
- 提供 Proto、Smali 和 XML 的 Tree-sitter 语法树检查脚本。

## 项目结构

```text
.
├── download.ps1             # 下载 Bilibili Android APK
├── extract.ps1              # 从 APK 提取 DEX 中的 com/bapis Smali
├── scripts/
│   ├── convert.js           # Smali -> Proto3
│   ├── extract.js           # Proto 声明/注释 -> XML
│   ├── backfill.js          # XML 注释 -> Proto 注释
│   └── comments.xsd         # XML 映射文件的 XSD Schema
├── tests/
│   ├── parse-proto.js       # Proto 语法树检查
│   ├── parse-smali.js       # Smali 语法树检查
│   ├── parse-xml.js         # XML 语法树检查
│   └── depends/parse.js     # 通用 Tree-sitter 解析及输出工具
├── package.json
└── pnpm-workspace.yaml
```

## 环境要求

### 必需工具

- Windows PowerShell（脚本使用 PowerShell/.NET API）。
- Java 运行环境，用于执行 `baksmali.jar`。
- [7-Zip](https://www.7-zip.org/)，并确保 `7z` 在 `PATH` 中；也可以在执行提取脚本时通过 `-SevenZip` 指定 `7z.exe` 路径。
- Node.js（建议使用当前 LTS 版本）。
- pnpm。项目的 `package.json` 将包管理器版本声明为 `pnpm@12.31.0`。
- `baksmali.jar`：需要自行准备并放在项目根目录，或在命令中指定其路径。该文件不随仓库提供。

## 快速开始

以下命令均在项目根目录的 PowerShell 中执行。

### 1. 安装 Node.js 依赖

```powershell
pnpm install
```

### 2. 下载 APK

```powershell
.\download.ps1
```

默认下载地址为：

```text
https://dl.hdslb.com/mobile/latest/android64/iBiliPlayer-bili.apk
```

默认输出为项目根目录下的 `bilibili.apk`，默认使用 8 个并发分片。也可以自定义参数：

```powershell
.\download.ps1 `
  -Url "https://example.com/bilibili.apk" `
  -OutFile ".\bilibili.apk" `
  -Threads 8 `
  -TimeoutSec 60
```

参数说明：

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `-Url` | Bilibili Android APK 地址 | APK 下载地址 |
| `-OutFile` | `当前目录\bilibili.apk` | 下载文件保存路径 |
| `-Threads` | `8` | 分片下载并发数；小文件或服务端不支持 Range 时会使用单线程 |
| `-TimeoutSec` | `60` | HTTP 请求超时时间（秒） |

### 3. 提取 `com/bapis` Smali 文件

确认 `baksmali.jar` 和 7-Zip 已准备好，然后执行：

```powershell
.\extract.ps1 `
  -ApkPath ".\bilibili.apk" `
  -BaksmaliJar ".\baksmali.jar" `
  -OutRoot ".\smalis"
```

脚本会从 APK 中提取所有 `classes*.dex`，检查其中是否包含 `Lcom/bapis/` 类；命中的 DEX 会被 baksmali 反汇编，并将 `com/bapis` 下的内容复制到 `smalis` 目录。

**目录提示**：`extract.ps1` 默认输出目录是 `out_bapis`，而 `convert.js` 默认从 `smalis/` 读取。上面的命令显式使用 `-OutRoot .\smalis`，让两个步骤的默认路径衔接起来。也可以保留 `out_bapis`，但需要在下一步显式指定输入目录。

如果 7-Zip 没有加入 `PATH`，可指定可执行文件：

```powershell
.\extract.ps1 -SevenZip "C:\Program Files\7-Zip\7z.exe"
```

### 4. 将 Smali 转换为 Proto3

```powershell
node .\scripts\convert.js .\smalis .\protos\outputs
```

参数依次为：

1. Smali 输入目录，默认 `smalis/`。
2. Proto 输出目录，默认 `protos/outputs`。

例如，如果上一步使用了默认输出目录 `out_bapis`：

```powershell
node .\scripts\convert.js .\out_bapis .\protos\outputs
```

转换脚本会扫描 Smali 文件并尝试识别 protobuf 消息、枚举和 Moss 服务，按包路径生成 `.proto` 文件。字段类型、引用、`map`、`repeated` 和 `oneof` 等结构会根据可识别的 Smali 信息进行转换。

### 5. 导出注释 XML

```powershell
node .\scripts\extract.js .\protos\outputs .\protos\comments
```

参数依次为 Proto 输入目录和 XML 输出目录。默认值分别为 `protos/inputs` 和 `protos/comments`。

执行后会生成：

| 文件 | 用途 |
| --- | --- |
| `comments.xml` | 仅包含 Proto 中已有注释的声明映射，适合整理和保留现有注释 |
| `symbols.xml` | 包含全部已识别声明；没有已有注释的声明会附带语义 ID，便于定位和补充注释 |
| `comments.xsd` | XML 文件的结构定义，可用于 XML Schema 校验 |

XML 会按 Proto 文件路径和声明层级组织，支持 `service`、`rpc`、`message`、`enum`、`oneof`、字段和枚举值等声明。

### 6. 编辑 XML 并回填注释

在 `protos/comments/comments.xml` 或 `protos/comments/symbols.xml` 中，为目标声明添加 `<comment>` 节点。例如：

```xml
<message name="Example">
    <comment>示例消息说明</comment>
    <field name="id" number="1">
        <comment>消息 ID</comment>
    </field>
</message>
```

回填时，XML 中的文件相对路径、声明名称和层级需要与对应 Proto 文件保持一致。建议优先修改 `symbols.xml`，因为它包含没有原始注释的全部声明。

仅回填 XML 中实际填写的注释：

```powershell
node .\scripts\backfill.js
```

默认输入和输出目录：

- XML 映射目录：`protos/comments`
- Proto 底稿目录：`protos/outputs`
- 回填结果目录：`protos/comments/backfill`

如需使用自定义目录，按以下顺序传参：

```powershell
node .\scripts\backfill.js <XML映射目录> <Proto底稿目录> <输出目录>
```

需要把 `symbols.xml` 中自动生成的语义 ID 也作为占位注释写入 Proto 时，追加 `--placeholder`（`--all` 为同义参数）：

```powershell
node .\scripts\backfill.js `
  .\protos\comments `
  .\protos\outputs `
  .\protos\comments\backfill `
  --placeholder
```

回填结果会写入输出目录，并保留 Proto 原有目录结构；原始 `protos/outputs` 不会被覆盖。

## 脚本参数速查

| 脚本 | 用途 | 参数顺序 | 默认值 |
| --- | --- | --- | --- |
| `download.ps1` | 下载 APK | `-Url -OutFile -Threads -TimeoutSec` | 见脚本参数说明 |
| `extract.ps1` | 提取 Smali | `-ApkPath -BaksmaliJar -OutRoot -SevenZip` | `bilibili.apk`、`baksmali.jar`、`out_bapis`、`7z` |
| `scripts/convert.js` | Smali 转 Proto | `[输入目录] [输出目录]` | `smalis/`、`protos/outputs` |
| `scripts/extract.js` | Proto 导出 XML | `[输入目录] [输出目录]` | `protos/inputs`、`protos/comments` |
| `scripts/backfill.js` | XML 回填 Proto | `[XML目录] [Proto目录] [输出目录] [--placeholder]` | `protos/comments`、`protos/outputs`、`protos/comments/backfill` |

## 语法树检查工具

项目提供三个独立的 Tree-sitter 解析脚本：

```powershell
node .\tests\parse-proto.js <proto文件路径> --print-sexp
node .\tests\parse-smali.js <smali文件路径> --print-cst
node .\tests\parse-xml.js <xml文件路径> --print-cst
```

常用选项：

| 选项 | 说明 |
| --- | --- |
| `--print-sexp` | 在控制台打印格式化的 S-expression |
| `--print-sexp-no-indent` | 打印不缩进的 S-expression |
| `--write-sexp` | 将 S-expression 写入 `tests/outputs/` |
| `--write-sexp-no-indent` | 将不缩进的 S-expression 写入文件 |
| `--print-cst` | 在控制台打印格式化的 CST JSON |
| `--print-cst-no-indent` | 打印不缩进的 CST JSON |
| `--print-cst-inspect` | 使用 Node.js `util.inspect` 打印 CST 对象 |
| `--write-cst` | 将 CST JSON 写入 `tests/outputs/` |
| `--write-cst-no-indent` | 将紧凑 CST JSON 写入文件 |
| `--only-type` | 写入 CST 时仅保留节点类型信息 |

使用 `--write-*` 选项前，请先创建输出目录：

```powershell
New-Item -ItemType Directory -Force .\tests\outputs
```

这些脚本用于解析结果检查和调试；当前 `package.json` 中的 `test` 命令仍是未配置测试的占位脚本，不代表完整自动化测试套件。

## 注意事项

- APK 下载地址指向 Bilibili 的 Android 客户端分发地址，实际可用性、版本和内容可能随时间变化。
- 提取流程依赖 APK 内部的 DEX 布局、`com/bapis` 包名以及 Smali 中保留的 protobuf 相关信息；客户端版本变化可能导致提取结果或转换覆盖范围变化。
- Smali 到 Proto 的转换是基于反汇编信息进行结构还原，生成结果应视为分析和开发参考。用于实际接口调用前，请检查字段编号、类型、导入路径、服务方法和嵌套结构。
- `baksmali.jar` 和 APK 不随仓库提供，请确保其来源可信，并遵守相关软件的许可条款及适用法律法规。
