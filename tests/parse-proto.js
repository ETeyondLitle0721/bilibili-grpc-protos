import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Parser from "tree-sitter";
import Proto from "tree-sitter-proto";
import fs from "node:fs/promises";
import url from "node:url";
import path from "node:path";

const __dirname = path.dirname(
    url.fileURLToPath(import.meta.url)
);

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

if (!process.argv.find((text) => text.startsWith("--"))) {
    console.log("可用选项:");

    console.log("  --print-sexp 在控制台打印 s-表达式（缩进）");
    console.log("  --print-sexp-no-indent 在控制台打印 s-表达式（不缩进）");
    console.log("  --write-sexp 将 s-表达式 写入 s-exp.txt 文件");
    console.log("  --write-sexp-no-indent 将 s-表达式 写入 s-exp.txt 文件（不缩进）");
    
    console.log("  --print-cst-inspect 在控制台打印 CST 对象（使用 util.inspect）");
    console.log("  --print-cst 在控制台打印 CST 对象（缩进）");
    console.log("  --print-cst-no-indent 在控制台打印 CST 对象（不缩进）");
    console.log("  --write-cst 将 CST 对象 写入 cst.json 文件");
    console.log("  --write-cst-no-indent 将 CST 对象 写入 cst.json 文件（不缩进）"); 

    console.log("  --only-type 用于控制写入 CST 对象 写入 JSON 文件是否仅包含类型信息")
}

if (!process.argv[2]) {
    console.error("[运行报错] 必须提供 proto 文件路径。");

    console.log("用法: node ./tests/parse-proto.js <proto-file-path>");

    process.exit(1);
}

const protoPath = resolve(root, process.argv[2]);

const parser = new Parser();
delete Proto.nodeTypeInfo;
parser.setLanguage(Proto);

const source = readFileSync(protoPath, "utf8");
const tree = parser.parse(source);

function tokenizeSexp(input) {
    const tokens = [];
    let i = 0;
    while (i < input.length) {
        const ch = input[i];
        if (/\s/.test(ch)) { i++; continue; }
        if (ch === "(" || ch === ")") { tokens.push(ch); i++; continue; }
        if (ch === '"') {
            const start = i++;
            while (i < input.length && input[i] !== '"') {
                if (input[i] === "\\") i++;
                i++;
            }
            tokens.push(input.slice(start, i + 1));
            i++;
            continue;
        }
        const start = i;
        while (i < input.length && !/[\s()"']/.test(input[i])) i++;
        tokens.push(input.slice(start, i));
    }
    return tokens;
}

function parseSexp(tokens) {
    let idx = 0;
    function parseNode() {
        const tok = tokens[idx++];
        if (tok === "(") {
            const list = [];
            while (idx < tokens.length && tokens[idx] !== ")") {
                list.push(parseNode());
            }
            idx++; // skip ')'
            return list;
        }
        return tok;
    }
    const roots = [];
    while (idx < tokens.length) roots.push(parseNode());
    return roots;
}

function formatSexp(nodes, { indent = 2, maxWidth = 80 } = {}) {
    function render(node, depth) {
        if (!Array.isArray(node)) return String(node);
        if (node.length === 0) return "()";

        const flat = `(${node.map(n => render(n, depth + 1)).join(" ")})`;
        const currentIndent = " ".repeat(depth * indent);
        if (!flat.includes("\n") && currentIndent.length + flat.length <= maxWidth) {
            return flat;
        }

        const head = !Array.isArray(node[0]) ? node[0] : null;
        const childIndent = " ".repeat((depth + 1) * indent);
        if (head && node.length > 1 && !Array.isArray(node[1])) {
            const firstLine = `(${head} ${node[1]}`;
            const rest = node.slice(2).map(n => `${childIndent}${render(n, depth + 1)}`);
            return rest.length ? `${firstLine}\n${rest.join("\n")})` : `${firstLine})`;
        }

        const parts = node.map(n => `${childIndent}${render(n, depth + 1)}`);
        return `(\n${parts.join("\n")}\n${currentIndent})`;
    }
    return nodes.map(n => render(n, 0)).join("\n\n");
}

/**
 * 将 Tree-sitter SyntaxNode 递归转成可 JSON 序列化的 CST 对象
 * @param {import('tree-sitter').SyntaxNode} node
 * @param {{ includeText?: boolean, maxTextLength?: number }} opts
 */
function serializeNode(node, opts = {}) {
    const { includeText = true, maxTextLength = 200 } = opts;

    const result = {
        "type": node.type, ...(
            process.argv.includes("--only-type") ? {} : {
                "isNamed": node.isNamed,
                "isMissing": node.isMissing,
                "hasError": node.hasError,
                "startPosition": node.startPosition, // { row, column }
                "endPosition": node.endPosition,
                "startIndex": node.startIndex,
                "endIndex": node.endIndex,
            }
        )
    };

    if (node.childCount === 0 && includeText) {
        const text = node.text;
        result.text = text.length > maxTextLength ? `${text.slice(0, maxTextLength)}…` : text;
    }

    if (node.childCount > 0) {
        result.children = node.children.map((child) => serializeNode(child, opts));
    }

    return result;
}

if (!tree) {
    throw new Error("解析失败：parser.parse 返回 null");
}

if (process.argv.includes("--print-sexp")) {
    console.log(formatSexp(parseSexp(tokenizeSexp(tree.rootNode.toString()))));
}

if (process.argv.includes("--print-sexp-no-indent")) {
    console.log(tree.rootNode.toString())
}

if (process.argv.includes("--write-sexp")) {
    const filepath = path.join(__dirname, "outputs/proto_s-exp.txt");

    fs.writeFile(filepath, formatSexp(parseSexp(tokenizeSexp(tree.rootNode.toString())))).
        then(() => fs.stat(filepath), (error) => console.error("文件写入失败: ", error)).
            then(({ size }) => console.log("写入 s-exp.txt 成功。文件大小: " + (
                size / 1024 / 1024).toFixed(3) + " MiB"));
}

if (process.argv.includes("--write-sexp-no-indent")) {
    const filepath = path.join(__dirname, "outputs/proto_s-exp.txt");

    fs.writeFile(filepath, tree.rootNode.toString()).
        then(() => fs.stat(filepath), (error) => console.error("文件写入失败: ", error)).
            then(({ size }) => console.log("写入 s-exp.txt 成功。文件大小: " + (
                size / 1024 / 1024).toFixed(3) + " MiB"));
}

if (process.argv.includes("--print-cst-inspect")) {
    console.log(serializeNode(tree.rootNode, { "includeText": true }));
}

if (process.argv.includes("--print-cst")) {
    console.log(JSON.stringify(serializeNode(tree.rootNode, { "includeText": true }), null, 4));
}

if (process.argv.includes("--print-cst-no-indent")) {
    console.log(JSON.stringify(serializeNode(tree.rootNode, { "includeText": true })));
}

if (process.argv.includes("--write-cst")) {
    const filepath = path.join(__dirname, "outputs/proto_cst.json");

    fs.writeFile(filepath, JSON.stringify(
        serializeNode(tree.rootNode, { "includeText": true }), null, 4
    )).then(() => fs.stat(filepath), (error) => console.error("文件写入失败: ", error)).
        then(({ size }) => console.log("写入 cst.json 成功。文件大小: " + (
            size / 1024 / 1024).toFixed(3) + " MiB"));
}

if (process.argv.includes("--write-cst-no-indent")) {
    const filepath = path.join(__dirname, "outputs/proto_cst.json");

    fs.writeFile(filepath, JSON.stringify(
        serializeNode(tree.rootNode, { "includeText": true })
    )).then(() => fs.stat(filepath), (error) => console.error("文件写入失败: ", error)).
        then(({ size }) => console.log("写入 cst.json 成功。文件大小: " + (
            size / 1024 / 1024).toFixed(3) + " MiB"));
}