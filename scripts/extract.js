import { readdir, readFile, mkdir, writeFile, copyFile, stat } from "node:fs/promises";
import { join, resolve, relative, extname, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import Parser from "tree-sitter";
import Proto from "tree-sitter-proto";

const [inputArg = "protos/inputs", outputArg = "protos/comments"] = process.argv.slice(2);
const inputRoot = resolve(inputArg);
const outputRoot = resolve(outputArg);
const xsdSource = resolve(dirname(fileURLToPath(import.meta.url)), "comments.xsd");

delete Proto.nodeTypeInfo;
const parser = new Parser();
parser.setLanguage(Proto);

function toPosix(path) {
    return path.split(/[\\/]/).join("/");
}

function escapeXml(text) {
    return String(text)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;")
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");
}

function escapeXmlComment(text) {
    return text.replace(/--/g, "- -").replace(/-$/, "- ");
}

function cleanCommentLines(text) {
    let body = text.trim();
    if (body.startsWith("/*")) {
        body = body.replace(/^\/\*/, "").replace(/\*\/$/, "");
    } else if (body.startsWith("//")) {
        body = body.slice(2);
    }
    return body.split(/\r?\n/)
        .map((line) => line.replace(/^\s*\*\s?/, "").trim())
        .filter(Boolean);
}

function textOf(node) {
    if (!node) return "";
    if (node.childCount === 0) return node.text;
    return node.children.map(textOf).join("");
}

function childOf(node, type) {
    return (node?.children ?? []).find((child) => child.type === type);
}

function intOf(node) {
    const text = node?.text ?? "";
    if (/^[+-]?0x[0-9a-fA-F]+$/.test(text)) return parseInt(text, 16);
    if (/^[+-]?0[0-7]+$/.test(text)) return parseInt(text, 8);
    return Number(text);
}

function describeDeclaration(node) {
    if (!node.isNamed) return null;
    switch (node.type) {
        case "service": {
            const name = textOf(childOf(node, "service_name"));
            return { "tag": "service", name, "body": node.children, "number": null };
        }
        case "rpc": {
            const name = textOf(childOf(node, "rpc_name"));
            return { "tag": "rpc", name, "body": null, "number": null };
        }
        case "message": {
            const name = textOf(childOf(node, "message_name"));
            const body = childOf(node, "message_body");
            return { "tag": "message", name, "body": body?.children ?? null, "number": null };
        }
        case "enum": {
            const name = textOf(childOf(node, "enum_name"));
            const body = childOf(node, "enum_body");
            return { "tag": "enum", name, "body": body?.children ?? null, "number": null };
        }
        case "oneof": {
            const name = textOf(childOf(node, "identifier"));
            return { "tag": "oneof", name, "body": node.children, "number": null };
        }
        case "field":
        case "map_field":
        case "oneof_field": {
            const name = textOf(childOf(node, "identifier"));
            const number = intOf(childOf(node, "field_number"));
            return { "tag": "field", name, "body": null, "number": Number.isFinite(number) ? number : null };
        }
        case "enum_field": {
            const name = textOf(childOf(node, "identifier"));
            const number = intOf(childOf(node, "int_lit"));
            return { "tag": "value", name, "body": null, "number": Number.isFinite(number) ? number : null };
        }
        default:
            return null;
    }
}

function collectDeclarationTree(rootNode) {
    const virtualRoot = { "children": [] };

    function visit(nodes, parent) {
        let pending = [];
        for (let index = 0; index < nodes.length; index++) {
            const node = nodes[index];
            if (node.type === "comment") {
                pending.push(...cleanCommentLines(node.text));
                continue;
            }
            const declaration = describeDeclaration(node);
            if (!declaration?.name) continue;

            const declarationNode = {
                "tag": declaration.tag,
                "name": declaration.name,
                "number": declaration.number,
                "lines": pending,
                "children": [],
            };
            pending = [];

            const next = nodes[index + 1];
            if (next?.type === "comment" && next.startPosition.row === node.endPosition.row) {
                declarationNode.lines.push(...cleanCommentLines(next.text));
                index++;
            }
            parent.children.push(declarationNode);
            if (declaration.body) visit(declaration.body, declarationNode);
        }
    }

    visit(rootNode.children, virtualRoot);
    return virtualRoot.children;
}

function countDeclarations(nodes) {
    let total = 0;
    let commented = 0;
    for (const node of nodes) {
        total++;
        if (node.lines.length > 0) commented++;
        const nested = countDeclarations(node.children);
        total += nested.total;
        commented += nested.commented;
    }
    return { total, commented };
}

function filterDeclarations(nodes) {
    const result = [];
    for (const node of nodes) {
        const children = filterDeclarations(node.children);
        if (node.lines.length > 0 || children.length > 0) {
            result.push({ ...node, "children": children });
        }
    }
    return result;
}

async function collectProtoFiles(dir, result = []) {
    for (const entry of await readdir(dir, { "withFileTypes": true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) await collectProtoFiles(path, result);
        else if (entry.isFile() && extname(entry.name) === ".proto") result.push(path);
    }
    return result;
}

function buildTree(entries, mode) {
    const root = { "dirs": new Map(), "files": new Map() };
    for (const entry of entries) {
        const parts = entry.path.split("/");
        const name = parts.pop();
        let node = root;
        for (const segment of parts) {
            if (!node.dirs.has(segment)) {
                node.dirs.set(segment, { "dirs": new Map(), "files": new Map() });
            }
            node = node.dirs.get(segment);
        }
        const children = mode === "all" ? entry.children : filterDeclarations(entry.children);
        node.files.set(name, { "children": children });
    }
    return root;
}

function pruneTree(node) {
    const dirs = new Map();
    for (const [segment, child] of node.dirs) {
        const pruned = pruneTree(child);
        if (pruned) dirs.set(segment, pruned);
    }
    const files = new Map();
    for (const [name, entry] of node.files) {
        if (entry.children.length > 0) files.set(name, entry);
    }
    if (dirs.size === 0 && files.size === 0) return null;
    return { "dirs": dirs, "files": files };
}

function renderDeclarations(nodes, mode, filePathParts, ancestorNames, indent, lines) {
    const pad = " ".repeat(indent);
    for (const node of nodes) {
        const nodeNames = [...ancestorNames, node.name];
        const attributes = [`name="${escapeXml(node.name)}"`];
        if (node.number !== null) attributes.push(`number="${node.number}"`);
        if (mode === "all" && node.lines.length === 0) {
            const semanticId = `${filePathParts.join("/")}#${node.tag}:${nodeNames.join(".")}`;
            lines.push(`${pad}<!-- ${escapeXmlComment(semanticId)} -->`);
        }
        const openTag = `<${node.tag} ${attributes.join(" ")}`;
        if (node.lines.length === 0 && node.children.length === 0) {
            lines.push(`${pad}${openTag}/>`);
            continue;
        }
        lines.push(`${pad}${openTag}>`);
        for (const line of node.lines) {
            lines.push(`${pad}    <comment>${escapeXml(line)}</comment>`);
        }
        renderDeclarations(node.children, mode, filePathParts, nodeNames, indent + 4, lines);
        lines.push(`${pad}</${node.tag}>`);
    }
}

function renderDirectoryContent(node, mode, dirParts, indent, lines) {
    const pad = " ".repeat(indent);
    for (const [segment, child] of [...node.dirs].sort(([a], [b]) => a.localeCompare(b))) {
        const chain = [segment];
        let current = child;
        while (current.files.size === 0 && current.dirs.size === 1) {
            const [nextSegment, nextChild] = [...current.dirs][0];
            chain.push(nextSegment);
            current = nextChild;
        }
        const childDirParts = [...dirParts, ...chain];
        lines.push(`${pad}<dir path="${escapeXml(chain.join("/"))}">`);
        renderDirectoryContent(current, mode, childDirParts, indent + 4, lines);
        lines.push(`${pad}</dir>`);
    }
    for (const [name, entry] of [...node.files].sort(([a], [b]) => a.localeCompare(b))) {
        lines.push(`${pad}<file name="${escapeXml(name)}">`);
        renderDeclarations(entry.children, mode, [...dirParts, name], [], indent + 4, lines);
        lines.push(`${pad}</file>`);
    }
}

function renderXml(mode, entries) {
    const tree = pruneTree(buildTree(entries, mode));
    const lines = [
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
        `<comments mode="${mode}" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="comments.xsd">`,
    ];
    if (tree) renderDirectoryContent(tree, mode, [], 4, lines);
    lines.push("</comments>");
    return `${lines.join("\n")}\n`;
}

async function main() {
    const inputStat = await stat(inputRoot).catch(() => null);
    if (!inputStat?.isDirectory()) {
        throw new Error(`输入目录不存在或不是目录: ${inputRoot}`);
    }

    const files = await collectProtoFiles(inputRoot);
    const entries = [];
    for (const file of files.sort()) {
        const filePath = toPosix(relative(inputRoot, file));
        const tree = parser.parse(await readFile(file, "utf8"));
        entries.push({ "path": filePath, "children": collectDeclarationTree(tree.rootNode) });
    }

    await mkdir(outputRoot, { "recursive": true });
    await writeFile(join(outputRoot, "comments.xml"), renderXml("existing", entries), "utf8");
    await writeFile(join(outputRoot, "symbols.xml"), renderXml("all", entries), "utf8");
    await copyFile(xsdSource, join(outputRoot, "comments.xsd"));
    const counts = entries.reduce((sum, entry) => {
        const nested = countDeclarations(entry.children);
        return { "total": sum.total + nested.total, "commented": sum.commented + nested.commented };
    }, { "total": 0, "commented": 0 });
    console.log(`扫描 ${files.length} 个 proto 文件，提取 ${counts.total} 个符号（含 ${counts.commented} 条已有注释），输出到 ${outputRoot}`);
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
