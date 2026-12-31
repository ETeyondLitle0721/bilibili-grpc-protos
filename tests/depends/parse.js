import { readFileSync } from "node:fs";
import { writeFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Parser from "tree-sitter";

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
 * @param {{ includeText?: boolean, maxTextLength?: number, onlyType?: boolean }} opts
 */
function serializeNode(node, opts = {}) {
    const { includeText = true, maxTextLength = 200, onlyType = false } = opts;

    const result = {
        "type": node.type, ...(
            onlyType ? {} : {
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

export function runParse({ language, kind, scriptName, argv = process.argv }) {
    const testsDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const root = resolve(testsDir, "..");
    const onlyType = argv.includes("--only-type");

    if (!argv.find((text) => text.startsWith("--"))) {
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

        console.log("  --only-type 用于控制写入 CST 对象 写入 JSON 文件是否仅包含类型信息");
    }

    if (!argv[2]) {
        console.error(`[运行报错] 必须提供 ${kind} 文件路径。`);

        console.log(`用法: node ./tests/${scriptName} <${kind}-file-path>`);

        process.exit(1);
    }

    const filePath = resolve(root, argv[2]);

    const parser = new Parser();
    parser.setLanguage(language);

    const source = readFileSync(filePath, "utf8");
    const tree = parser.parse(source);

    if (!tree) {
        throw new Error("解析失败：parser.parse 返回 null");
    }

    const serialized = () => serializeNode(tree.rootNode, { "includeText": true, onlyType });

    function writeOutput(filename, content) {
        const filepath = join(testsDir, "outputs", filename);

        writeFile(filepath, content).
            then(() => stat(filepath)).
            then(({ size }) => console.log(`写入 ${filename} 成功。文件大小: ` + (
                size / 1024 / 1024).toFixed(3) + " MiB")).
            catch((error) => console.error("文件写入失败: ", error));
    }

    if (argv.includes("--print-sexp")) {
        console.log(formatSexp(parseSexp(tokenizeSexp(tree.rootNode.toString()))));
    }

    if (argv.includes("--print-sexp-no-indent")) {
        console.log(tree.rootNode.toString());
    }

    if (argv.includes("--write-sexp")) {
        writeOutput(`${kind}_s-exp.txt`, formatSexp(parseSexp(tokenizeSexp(tree.rootNode.toString()))));
    }

    if (argv.includes("--write-sexp-no-indent")) {
        writeOutput(`${kind}_s-exp.txt`, tree.rootNode.toString());
    }

    if (argv.includes("--print-cst-inspect")) {
        console.log(serialized());
    }

    if (argv.includes("--print-cst")) {
        console.log(JSON.stringify(serialized(), null, 4));
    }

    if (argv.includes("--print-cst-no-indent")) {
        console.log(JSON.stringify(serialized()));
    }

    if (argv.includes("--write-cst")) {
        writeOutput(`${kind}_cst.json`, JSON.stringify(serialized(), null, 4));
    }

    if (argv.includes("--write-cst-no-indent")) {
        writeOutput(`${kind}_cst.json`, JSON.stringify(serialized()));
    }
}
