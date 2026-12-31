import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Parser from "tree-sitter";
import Smali from "tree-sitter-smali";
import fs from "node:fs/promises";
import url from "node:url";
import path from "node:path";

const __dirname = path.dirname(
    url.fileURLToPath(import.meta.url)
);

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const smaliPath = resolve(root, "smalis/bilibili/account/fission/v1/AnimateIcon.smali");

const parser = new Parser();
parser.setLanguage(Smali);

const source = readFileSync(smaliPath, "utf8");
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
    console.log(tokens);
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
        "type": node.type,
        "isNamed": node.isNamed,
        "isMissing": node.isMissing,
        "hasError": node.hasError,
        "startPosition": node.startPosition, // { row, column }
        "endPosition": node.endPosition,
        "startIndex": node.startIndex,
        "endIndex": node.endIndex,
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

if (process.argv.includes("--s-string")) {
    console.log(formatSexp(parseSexp(tokenizeSexp(tree.rootNode.toString()))));
}

if (process.argv.includes("--cst")) {
    console.log(serializeNode(tree.rootNode, { "includeText": true }));
}

if (process.argv.includes("--write_json")) {
    fs.writeFile(path.join(__dirname, "cst-output.json"), JSON.stringify(
        serializeNode(tree.rootNode, { "includeText": true }), null, 4
    ));
}