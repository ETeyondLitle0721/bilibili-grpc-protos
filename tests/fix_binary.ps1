$NODE_HEADERS = "$env:LOCALAPPDATA\node-gyp\Cache\25.2.1"
$MSVC = "E:\Microsoft Visual Studio\VC\Tools\MSVC\14.52.37025"
$SDK = "C:\Program Files (x86)\Windows Kits\10"
$env:INCLUDE = "$MSVC\include;$SDK\Include\10.0.26100.0\ucrt;$SDK\Include\10.0.26100.0\um;$SDK\Include\10.0.26100.0\shared"
$env:LIB = "$MSVC\lib\x64;$SDK\Lib\10.0.26100.0\ucrt\x64;$SDK\Lib\10.0.26100.0\um\x64"
& "$MSVC\bin\Hostx64\x64\cl.exe" /nologo /TC /LD /O2 /DNAPI_VERSION=8 "/I$NODE_HEADERS\include\node" "/Inode_modules\tree-sitter-smali\src" "node_modules\.cache\smali-napi\binding.c" "node_modules\tree-sitter-smali\src\parser.c" "node_modules\tree-sitter-smali\src\scanner.c" "/Fe:node_modules\.cache\smali-napi\tree_sitter_smali_binding.node" "/link" "/LIBPATH:$NODE_HEADERS\x64" "node.lib"
Copy-Item -LiteralPath "node_modules\.cache\smali-napi\tree_sitter_smali_binding.node" -Destination "node_modules\tree-sitter-smali\build\Release\tree_sitter_smali_binding.node" -Force
