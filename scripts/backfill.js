import { readdir, readFile, mkdir, writeFile, stat } from "node:fs/promises";
import { join, resolve, relative, extname } from "node:path";
import Parser from "tree-sitter";
import Xml from "tree-sitter-xml";
import Proto from "tree-sitter-proto";

const [xmlArg = "protos/comments", protoArg = "protos/outputs", outputArg = "protos/comments/backfill"] = process.argv.slice(2);
const xmlRoot = resolve(xmlArg);
const protoRoot = resolve(protoArg);
const outputRoot = resolve(outputArg);
const placeholderMode = process.argv.includes("--placeholder") || process.argv.includes("--all");

const xmlParser = new Parser();
xmlParser.setLanguage(Xml);
delete Proto.nodeTypeInfo;
const protoParser = new Parser();
protoParser.setLanguage(Proto);

const XML_ENTITIES = {
    "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": "\"", "&apos;": "'",
};

function toPosix(path) {
    return path.split(/[\\/]/).join("/");
}

function decodeXmlEntities(text) {
    return text.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|amp|lt|gt|quot|apos);/g, (match, hex, dec) => {
        if (hex) return String.fromCodePoint(parseInt(hex, 16));
        if (dec) return String.fromCodePoint(parseInt(dec, 10));
        return XML_ENTITIES[match];
    });
}

function firstChildOf(node, type) {
    return (node?.children ?? []).find((child) => child.type === type);
}

function childrenOf(node, type) {
    return (node?.children ?? []).filter((child) => child.type === type);
}

function textOf(node) {
    if (!node) return "";
    if (node.childCount === 0) return node.text;
    return node.children.map(textOf).join("");
}

function childTextOf(node, type) {
    return decodeXmlEntities(textOf(firstChildOf(node, type)));
}

function elementName(element) {
    const startTag = firstChildOf(element, "start_tag") ?? firstChildOf(element, "self_closing_tag");
    return childTextOf(startTag, "tag_name");
}

function elementAttributes(element) {
    const startTag = firstChildOf(element, "start_tag") ?? firstChildOf(element, "self_closing_tag");
    const attributes = new Map();
    for (const attribute of childrenOf(startTag, "attribute")) {
        const key = childTextOf(attribute, "attribute_name");
        const value = childTextOf(firstChildOf(attribute, "quoted_attribute_value"), "attribute_value");
        attributes.set(key, value);
    }
    return attributes;
}

function elementText(element) {
    return (element?.children ?? [])
        .filter((child) => child.type === "text" || child.type === "entity")
        .map((child) => decodeXmlEntities(child.text))
        .join("");
}

function xmlCommentText(node) {
    return node.text.replace(/^<!--/, "").replace(/-->$/, "").trim();
}

function mergeMapping(target, id, { lines = [], placeholder = null }) {
    if (!target.has(id)) target.set(id, { "lines": [], "placeholder": null });
    const entry = target.get(id);
    if (lines.length > 0 && entry.lines.length === 0) entry.lines = lines;
    if (placeholder && !entry.placeholder) entry.placeholder = placeholder;
}

function parseXmlMapping(source, mapping) {
    const root = xmlParser.parse(source).rootNode;
    if (root.hasError) throw new Error("XML 解析存在语法错误");

    function visitXml(nodes, dirParts, ancestorNames) {
        let placeholder = null;
        for (const node of nodes) {
            if (node.type === "comment") {
                placeholder = xmlCommentText(node);
                continue;
            }
            if (node.type !== "element") continue;
            const tag = elementName(node);
            const attributes = elementAttributes(node);
            if (tag === "dir") {
                visitXml(node.children, [...dirParts, attributes.get("path") ?? ""], []);
            } else if (tag === "file") {
                const filePath = [...dirParts, attributes.get("name") ?? ""].join("/");
                visitXml(node.children, [filePath], []);
            } else {
                const name = attributes.get("name") ?? "";
                const nodeNames = [...ancestorNames, name];
                const id = `${dirParts.join("/")}#${tag}:${nodeNames.join(".")}`;
                const lines = childrenOf(node, "element")
                    .filter((child) => elementName(child) === "comment")
                    .map(elementText)
                    .filter(Boolean);
                mergeMapping(mapping, id, { lines, placeholder });
                visitXml(node.children, dirParts, nodeNames);
            }
            placeholder = null;
        }
    }

    const documentElement = firstChildOf(root, "element");
    visitXml(documentElement?.children ?? [], [], []);
}

async function collectFiles(dir, result = []) {
    for (const entry of await readdir(dir, { "withFileTypes": true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) await collectFiles(path, result);
        else if (entry.isFile() && extname(entry.name) === ".proto") result.push(path);
    }
    return result;
}

function protoTextOf(node) {
    if (!node) return "";
    if (node.childCount === 0) return node.text;
    return node.children.map(protoTextOf).join("");
}

function protoChildOf(node, type) {
    return (node?.children ?? []).find((child) => child.type === type);
}

function describeProtoDeclaration(node) {
    if (!node.isNamed) return null;
    switch (node.type) {
        case "service":
            return { "tag": "service", "name": protoTextOf(protoChildOf(node, "service_name")), "body": node.children };
        case "rpc":
            return { "tag": "rpc", "name": protoTextOf(protoChildOf(node, "rpc_name")), "body": null };
        case "message": {
            const body = protoChildOf(node, "message_body");
            return { "tag": "message", "name": protoTextOf(protoChildOf(node, "message_name")), "body": body?.children ?? null };
        }
        case "enum": {
            const body = protoChildOf(node, "enum_body");
            return { "tag": "enum", "name": protoTextOf(protoChildOf(node, "enum_name")), "body": body?.children ?? null };
        }
        case "oneof":
            return { "tag": "oneof", "name": protoTextOf(protoChildOf(node, "identifier")), "body": node.children };
        case "field":
        case "map_field":
        case "oneof_field":
            return { "tag": "field", "name": protoTextOf(protoChildOf(node, "identifier")), "body": null };
        case "enum_field":
            return { "tag": "value", "name": protoTextOf(protoChildOf(node, "identifier")), "body": null };
        default:
            return null;
    }
}

function collectProtoDeclarations(rootNode, filePath) {
    const declarations = new Map();

    function visit(nodes, ancestorNames) {
        for (const node of nodes) {
            const declaration = describeProtoDeclaration(node);
            if (!declaration?.name) continue;
            const nodeNames = [...ancestorNames, declaration.name];
            const id = `${filePath}#${declaration.tag}:${nodeNames.join(".")}`;
            declarations.set(node.startPosition.row, id);
            if (declaration.body) visit(declaration.body, nodeNames);
        }
    }

    visit(rootNode.children, []);
    return declarations;
}

function isCommentLine(text) {
    return /^\s*\/\//.test(text);
}

function trimTrailingComments(out) {
    while (out.length > 0 && isCommentLine(out.at(-1))) out.pop();
}

function backfillProto(source, filePath, mapping) {
    const declarations = collectProtoDeclarations(protoParser.parse(source).rootNode, filePath);
    const endsWithNewline = source.endsWith("\n");
    const lines = source.split(/\r?\n/);
    if (endsWithNewline) lines.pop();
    const out = [];
    let applied = 0;

    for (let index = 0; index < lines.length; index++) {
        const line = lines[index];
        const id = declarations.get(index);
        if (!id) {
            out.push(line);
            continue;
        }
        trimTrailingComments(out);
        const entry = mapping.get(id);
        const commentLines = entry?.lines?.length > 0
            ? entry.lines
            : (placeholderMode && entry?.placeholder ? [entry.placeholder] : []);
        const indent = line.match(/^\s*/)[0];
        for (const text of commentLines) out.push(`${indent}// ${text}`);
        if (commentLines.length > 0) applied++;
        out.push(line);
    }
    return { "content": `${out.join("\n")}${endsWithNewline ? "\n" : ""}`, "applied": applied };
}

async function main() {
    const xmlStat = await stat(xmlRoot).catch(() => null);
    if (!xmlStat?.isDirectory()) throw new Error(`XML 映射目录不存在或不是目录: ${xmlRoot}`);
    const protoStat = await stat(protoRoot).catch(() => null);
    if (!protoStat?.isDirectory()) throw new Error(`proto 底稿目录不存在或不是目录: ${protoRoot}`);

    const mapping = new Map();
    let xmlCount = 0;
    for (const name of ["comments.xml", "symbols.xml"]) {
        const path = join(xmlRoot, name);
        const content = await readFile(path, "utf8").catch(() => null);
        if (content !== null) {
            parseXmlMapping(content, mapping);
            xmlCount++;
        }
    }
    if (xmlCount === 0) throw new Error(`未在 ${xmlRoot} 中找到 comments.xml 或 symbols.xml`);

    const files = await collectFiles(protoRoot);
    await mkdir(outputRoot, { "recursive": true });
    let modified = 0;
    let applied = 0;
    for (const file of files) {
        const relPath = toPosix(relative(protoRoot, file));
        const source = await readFile(file, "utf8");
        const result = backfillProto(source, relPath, mapping);
        if (result.content !== source) modified++;
        applied += result.applied;
        const outPath = join(outputRoot, relPath);
        await mkdir(join(outPath, ".."), { "recursive": true });
        await writeFile(outPath, result.content, "utf8");
    }
    const modeName = placeholderMode ? "占位符模式" : "仅已有注释模式";
    console.log(`读取 ${xmlCount} 个 XML 映射，回填 ${files.length} 个 proto（${modeName}），${modified} 个文件有改动，写入 ${applied} 条注释到 ${outputRoot}`);
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
