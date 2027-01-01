import { readdir, readFile, mkdir, writeFile, stat } from "node:fs/promises";
import { join, resolve, extname } from "node:path";
import Parser from "tree-sitter";
import Smali from "tree-sitter-smali";

const [inputArg = "smalis/", outputArg = "protos/outputs"] = process.argv.slice(2);
const inputRoot = resolve(inputArg);
const outputRoot = resolve(outputArg);

const parser = new Parser();
parser.setLanguage(Smali);

const PRIMITIVES = {
    "B": "int32", "C": "int32", "D": "double", "F": "float",
    "I": "int32", "J": "int64", "S": "int32", "Z": "bool",
};

const BOXED_OR_COMMON = {
    "Ljava/lang/Integer;": "int32",
    "Ljava/lang/Long;": "int64",
    "Ljava/lang/Boolean;": "bool",
    "Ljava/lang/Float;": "float",
    "Ljava/lang/Double;": "double",
    "Ljava/lang/String;": "string",
    "Ljava/lang/ByteString;": "bytes",
    "Lcom/google/protobuf/ByteString;": "bytes",
};

const WRAPPERS_IMPORT = "google/protobuf/wrappers.proto";
const WELL_KNOWN = {
    "Lcom/google/protobuf/Any;": ["google.protobuf.Any", "google/protobuf/any.proto"],
    "Lcom/google/protobuf/Empty;": ["google.protobuf.Empty", "google/protobuf/empty.proto"],
    "Lcom/google/protobuf/Timestamp;": ["google.protobuf.Timestamp", "google/protobuf/timestamp.proto"],
    "Lcom/google/protobuf/Duration;": ["google.protobuf.Duration", "google/protobuf/duration.proto"],
    "Lcom/google/protobuf/Struct;": ["google.protobuf.Struct", "google/protobuf/struct.proto"],
    "Lcom/google/protobuf/Value;": ["google.protobuf.Value", "google/protobuf/struct.proto"],
    "Lcom/google/protobuf/DoubleValue;": ["google.protobuf.DoubleValue", WRAPPERS_IMPORT],
    "Lcom/google/protobuf/FloatValue;": ["google.protobuf.FloatValue", WRAPPERS_IMPORT],
    "Lcom/google/protobuf/Int64Value;": ["google.protobuf.Int64Value", WRAPPERS_IMPORT],
    "Lcom/google/protobuf/UInt64Value;": ["google.protobuf.UInt64Value", WRAPPERS_IMPORT],
    "Lcom/google/protobuf/Int32Value;": ["google.protobuf.Int32Value", WRAPPERS_IMPORT],
    "Lcom/google/protobuf/UInt32Value;": ["google.protobuf.UInt32Value", WRAPPERS_IMPORT],
    "Lcom/google/protobuf/BoolValue;": ["google.protobuf.BoolValue", WRAPPERS_IMPORT],
    "Lcom/google/protobuf/StringValue;": ["google.protobuf.StringValue", WRAPPERS_IMPORT],
    "Lcom/google/protobuf/BytesValue;": ["google.protobuf.BytesValue", WRAPPERS_IMPORT],
    "Lcom/google/rpc/Status;": ["bilibili.rpc.Status", "bilibili/rpc/status.proto"],
};

const REPEATED_ELEMENT_TYPES = {
    "Lcom/google/protobuf/Internal$LongList;": "int64",
    "Lcom/google/protobuf/Internal$IntList;": "int32",
    "Lcom/google/protobuf/Internal$BooleanList;": "bool",
    "Lcom/google/protobuf/Internal$FloatList;": "float",
    "Lcom/google/protobuf/Internal$DoubleList;": "double",
    "Lcom/google/protobuf/Internal$ByteStringList;": "bytes",
    "Lcom/google/protobuf/Internal$StringList;": "string",
};
const REPEATED_DESCRIPTORS = new Set([
    "Lcom/google/protobuf/Internal$ProtobufList;",
    "Ljava/util/List;",
    ...Object.keys(REPEATED_ELEMENT_TYPES),
]);
const MAP_DESCRIPTORS = new Set([
    "Lcom/google/protobuf/MapFieldLite;",
    "Ljava/util/Map;",
]);
const MODIFIER_TYPES = new Set([
    "public", "private", "protected", "static", "final", "enum", "abstract", "synthetic",
]);

function childrenOf(node, type) {
    return (node?.children ?? []).filter((child) => child.type === type);
}

function firstChildOf(node, type) {
    return (node?.children ?? []).find((child) => child.type === type);
}

function collectNodes(node, type, result = []) {
    if (!node) return result;
    if (node.type === type) result.push(node);
    for (const child of node.children ?? []) collectNodes(child, type, result);
    return result;
}

function getModifiers(node) {
    const modifiers = new Set();
    for (const child of node?.children ?? []) {
        if (child.type === "access_modifiers" || child.type === "access_modifier") {
            for (const mod of getModifiers(child)) modifiers.add(mod);
        } else if (MODIFIER_TYPES.has(child.type)) {
            modifiers.add(child.type);
        }
    }
    return modifiers;
}

function getSignature(node) {
    for (const annotation of childrenOf(node, "annotation_directive")) {
        const annotationType = firstChildOf(annotation, "class_identifier")?.text ?? "";
        if (!annotationType.includes("Signature")) continue;
        const annotationValue = collectNodes(annotation, "annotation_value")[0];
        return collectNodes(annotationValue, "string_fragment")
            .map((fragment) => fragment.text)
            .join("");
    }
    return "";
}

function parseSmaliNumber(text) {
    return /^[+-]?0x[0-9a-fA-F]+$/.test(text) ? parseInt(text, 16) : Number(text);
}

function parseFields(root) {
    return childrenOf(root, "field_definition").flatMap((definition) => {
        const identifier = firstChildOf(definition, "field_identifier");
        const typeNode = firstChildOf(definition, "field_type");
        if (!identifier || !typeNode) return [];
        const numberNode = firstChildOf(definition, "number");
        return [{
            "name": identifier.text,
            "modifiers": getModifiers(definition),
            "descriptor": typeNode.text,
            "value": numberNode ? parseSmaliNumber(numberNode.text) : null,
            "signature": getSignature(definition),
        }];
    });
}

function parseMethods(root) {
    return childrenOf(root, "method_definition").flatMap((definition) => {
        const signature = firstChildOf(definition, "method_signature");
        const identifier = firstChildOf(signature, "method_identifier");
        if (!identifier) return [];
        const text = signature.text;
        const open = text.indexOf("(");
        const close = text.indexOf(")", open);
        return [{
            "name": identifier.text,
            "params": text.slice(open + 1, close),
            "ret": text.slice(close + 1),
            "signature": getSignature(definition),
        }];
    });
}

function parseClass(source) {
    const root = parser.parse(source).rootNode;
    const classId = firstChildOf(childrenOf(root, "class_directive")[0], "class_identifier");
    const superId = firstChildOf(childrenOf(root, "super_directive")[0], "class_identifier");
    const interfaces = childrenOf(root, "implements_directive")
        .map((directive) => firstChildOf(directive, "class_identifier")?.text)
        .filter(Boolean);
    if (!classId) return null;
    return {
        "descriptor": classId.text,
        "superDescriptor": superId?.text ?? "",
        interfaces,
        "fields": parseFields(root),
        "methods": parseMethods(root),
    };
}

function stripDescriptor(descriptor) {
    return descriptor.startsWith("L") && descriptor.endsWith(";")
        ? descriptor.slice(1, -1)
        : descriptor;
}

function splitDescriptor(descriptor) {
    const parts = stripDescriptor(descriptor).split("/");
    return { "packageParts": parts.slice(0, -1), "name": parts.at(-1) };
}

function protoPackageParts(descriptor) {
    const { packageParts } = splitDescriptor(descriptor);
    const bapisIndex = packageParts.indexOf("bapis");
    const start = packageParts[0] === "com" && bapisIndex === 1 ? 2 : 0;
    return packageParts.slice(start);
}

function sameParts(a, b) {
    return a.length === b.length && a.every((part, index) => part === b[index]);
}

function protoPathForPackage(packageParts) {
    const last = packageParts.at(-1);
    const stem = /^v\d+$/.test(last) && packageParts.length >= 2
        ? packageParts.at(-2)
        : last;
    return `${packageParts.join("/")}/${stem}.proto`;
}

function genericArgs(signature) {
    const open = signature.indexOf("<");
    const close = signature.lastIndexOf(">");
    if (open < 0 || close <= open) return [];
    return [...signature.slice(open + 1, close).matchAll(/L[A-Za-z0-9_/$]+;/g)]
        .map((match) => match[0]);
}

function camelToUpperSnake(text) {
    return text.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase();
}

function pascalCase(snake) {
    return snake.toLowerCase().replace(/(?:^|_)([a-z0-9])/g, (_, ch) => ch.toUpperCase());
}

function classify(klass) {
    const { descriptor, superDescriptor, interfaces, fields } = klass;
    if (descriptor.includes("$")) {
        if (superDescriptor === "Ljava/lang/Enum;" && descriptor.endsWith("$SettingCase;")) {
            return "oneof_case";
        }
        if (superDescriptor === "Lcom/google/protobuf/GeneratedMessageLite;"
            || superDescriptor === "Lcom/google/protobuf/GeneratedMessageV3;") {
            return "nested_message";
        }
        return null;
    }
    if (superDescriptor === "Lcom/google/protobuf/GeneratedMessageLite;"
        || superDescriptor === "Lcom/google/protobuf/GeneratedMessageV3;") {
        return "message";
    }
    if (superDescriptor === "Ljava/lang/Enum;"
        && interfaces.includes("Lcom/google/protobuf/Internal$EnumLite;")) {
        return "enum";
    }
    if (descriptor.endsWith("Moss;")
        && fields.some((field) => field.descriptor === "Lcom/bilibili/lib/moss/api/MossService;")) {
        return "service";
    }
    return null;
}

async function collectSmaliFiles(dir, result = []) {
    for (const entry of await readdir(dir, { "withFileTypes": true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
            await collectSmaliFiles(path, result);
        } else if (entry.isFile() && extname(entry.name) === ".smali") {
            result.push(path);
        }
    }
    return result;
}

function mapType(descriptor, currentPackageParts, imports) {
    if (typeof descriptor !== "string") return null;
    if (PRIMITIVES[descriptor]) return PRIMITIVES[descriptor];
    if (BOXED_OR_COMMON[descriptor]) return BOXED_OR_COMMON[descriptor];
    if (WELL_KNOWN[descriptor]) {
        const [type, importPath] = WELL_KNOWN[descriptor];
        imports.add(importPath);
        return type;
    }
    if (!descriptor.startsWith("L") || !descriptor.endsWith(";") || !descriptor.includes("/")) {
        return null;
    }
    const { name } = splitDescriptor(descriptor);
    const protoName = name.replaceAll("$", ".");
    const targetPackageParts = protoPackageParts(descriptor);
    if (targetPackageParts.length === 0) return null;
    if (sameParts(targetPackageParts, currentPackageParts)) return protoName;
    imports.add(protoPathForPackage(targetPackageParts));
    return `.${targetPackageParts.join(".")}.${protoName}`;
}

function fieldNumberMap(fields) {
    const numbers = new Map();
    for (const field of fields) {
        if (field.name.endsWith("_FIELD_NUMBER") && field.value !== null) {
            numbers.set(field.name.slice(0, -"_FIELD_NUMBER".length), field.value);
        }
    }
    return numbers;
}

function renderField(protoName, number, descriptor, signature, currentPackageParts, imports) {
    if (MAP_DESCRIPTORS.has(descriptor)) {
        const args = genericArgs(signature);
        const keyType = mapType(args[0], currentPackageParts, imports) ?? "string";
        const valueType = mapType(args[1], currentPackageParts, imports) ?? "string";
        return `map<${keyType}, ${valueType}> ${protoName} = ${number};`;
    }
    if (REPEATED_DESCRIPTORS.has(descriptor)) {
        const args = genericArgs(signature);
        const elementType = mapType(args[0], currentPackageParts, imports)
            ?? REPEATED_ELEMENT_TYPES[descriptor]
            ?? "string";
        return `repeated ${elementType} ${protoName} = ${number};`;
    }
    if (descriptor === "[B") return `bytes ${protoName} = ${number};`;
    if (descriptor.startsWith("[")) {
        const elementType = mapType(descriptor.slice(1), currentPackageParts, imports) ?? "int32";
        return `repeated ${elementType} ${protoName} = ${number};`;
    }
    const type = mapType(descriptor, currentPackageParts, imports);
    if (!type) return null;
    return `${type} ${protoName} = ${number};`;
}

function renderMessage(klass, packageParts, units, imports, nestedByParent) {
    const numbers = fieldNumberMap(klass.fields);
    const getterReturn = new Map(klass.methods.map((method) => [method.name, method.ret]));
    const rendered = [];
    const oneofFieldBases = new Set();

    for (const unit of units) {
        if (unit.kind !== "oneof_case") continue;
        const prefix = stripDescriptor(unit.descriptor).slice(0, -"$SettingCase".length);
        if (prefix !== stripDescriptor(klass.descriptor)) continue;
        const cases = unit.fields
            .filter((field) => field.modifiers.has("enum") && !field.name.endsWith("_NOT_SET"))
            .map((field) => field.name)
            .filter((name) => numbers.has(name));
        if (cases.length === 0) continue;
        const lines = cases.map((name) => {
            const ret = getterReturn.get(`get${pascalCase(name)}`);
            const line = renderField(
                name.toLowerCase(), numbers.get(name), ret ?? "Ljava/lang/String;",
                "", packageParts, imports,
            );
            if (line) oneofFieldBases.add(name);
            return line;
        }).filter(Boolean);
        if (lines.length > 0) {
            const caseEnumName = unit.descriptor.split("/").at(-1).slice(0, -1);
            const oneofName = camelToUpperSnake(caseEnumName.split("$").at(-1).slice(0, -"Case".length)).toLowerCase();
            rendered.push(`oneof ${oneofName} {\n${lines.map((line) => `        ${line}`).join("\n")}\n    }`);
        }
    }

    for (const [base, number] of numbers) {
        if (oneofFieldBases.has(base)) continue;
        const instanceField = klass.fields.find((field) => !field.modifiers.has("static")
            && field.name.endsWith("_")
            && camelToUpperSnake(field.name.slice(0, -1)) === base);
        if (!instanceField) continue;
        const line = renderField(
            base.toLowerCase(), number, instanceField.descriptor,
            instanceField.signature, packageParts, imports,
        );
        if (line) rendered.push(line);
    }

    rendered.sort((a, b) => {
        const na = Number(a.match(/=\s*(\d+);/)?.[1] ?? 0);
        const nb = Number(b.match(/=\s*(\d+);/)?.[1] ?? 0);
        return na - nb;
    });
    const body = rendered.map((line) => `    ${line}`);
    for (const child of nestedByParent.get(stripDescriptor(klass.descriptor)) ?? []) {
        const childDefinition = renderMessage(child, packageParts, units, imports, nestedByParent);
        body.push(...childDefinition.split("\n").map((line) => `    ${line}`));
    }
    const messageName = klass.descriptor.split("/").at(-1).slice(0, -1).split("$").at(-1);
    return `message ${messageName} {\n${body.join("\n")}\n}`;
}

function renderEnum(klass) {
    const values = new Map();
    for (const field of klass.fields) {
        if (field.modifiers.has("enum")) values.set(field.name, 0);
        else if (field.name.endsWith("_VALUE") && field.value !== null) {
            values.set(field.name.slice(0, -"_VALUE".length), field.value);
        }
    }
    const lines = [...values]
        .filter(([name]) => name !== "UNRECOGNIZED")
        .sort((a, b) => a[1] - b[1])
        .map(([name, value]) => `    ${name} = ${value};`);
    return `enum ${klass.descriptor.split("/").at(-1).slice(0, -1)} {\n${lines.join("\n")}\n}`;
}

function renderService(klass, packageParts, imports) {
    const lines = [];
    for (const method of klass.methods) {
        if (!method.name.startsWith("execute")) continue;
        const rpcName = method.name.slice("execute".length);
        const params = [...method.params.matchAll(/L[A-Za-z0-9_/$]+;/g)].map((m) => m[0]);
        const returnDescriptor = method.ret;
        if (params.length !== 1 || !returnDescriptor.startsWith("L")) continue;
        const reqType = mapType(params[0], packageParts, imports);
        const replyType = mapType(returnDescriptor, packageParts, imports);
        if (!reqType || !replyType) continue;
        lines.push(`    rpc ${rpcName} (${reqType}) returns (${replyType});`);
    }
    const serviceName = klass.descriptor.split("/").at(-1).slice(0, -1).replace(/Moss$/, "");
    return `service ${serviceName} {\n${lines.join("\n")}\n}`;
}

async function main() {
    const inputStat = await stat(inputRoot).catch(() => null);
    if (!inputStat?.isDirectory()) {
        throw new Error(`输入目录不存在或不是目录: ${inputRoot}`);
    }

    const files = await collectSmaliFiles(inputRoot);
    const units = [];
    for (const file of files) {
        const name = file.split(/[\\/]/).at(-1);
        const source = await readFile(file, "utf8");
        if (name.includes("$") && !name.includes("$SettingCase")
            && !source.includes("GeneratedMessageLite;")) continue;
        if (!name.includes("$") && !(
            source.includes("GeneratedMessageLite")
            || source.includes("GeneratedMessageV3")
            || source.includes("EnumLite")
            || source.includes("MossService")
        )) continue;
        const klass = parseClass(source);
        if (!klass) continue;
        const kind = classify(klass);
        if (kind) units.push({ kind, ...klass });
    }

    const nestedByParent = new Map();
    for (const unit of units) {
        if (unit.kind !== "nested_message") continue;
        const fullName = stripDescriptor(unit.descriptor);
        const parent = fullName.slice(0, fullName.lastIndexOf("$"));
        if (!nestedByParent.has(parent)) nestedByParent.set(parent, []);
        nestedByParent.get(parent).push(unit);
    }

    // 有些 Java 外部类只有嵌套 protobuf 消息（如 BAPILiveRTCUserProto$User），
    // 为其补一个容器 message，保证 .pkg.Outer.Inner 形式的引用可解析。
    const topLevelNames = new Set(units
        .filter((unit) => unit.kind === "message")
        .map((unit) => stripDescriptor(unit.descriptor)));
    for (const parent of nestedByParent.keys()) {
        if (topLevelNames.has(parent)) continue;
        units.push({
            "kind": "message",
            "descriptor": `L${parent};`,
            "superDescriptor": "",
            "interfaces": [],
            "fields": [],
            "methods": [],
        });
        topLevelNames.add(parent);
    }

    const packages = new Map();
    for (const unit of units) {
        if (unit.kind === "oneof_case" || unit.kind === "nested_message") continue;
        const packageParts = protoPackageParts(unit.descriptor);
        if (packageParts.length === 0) continue;
        const packagePath = packageParts.join("/");
        if (!packages.has(packagePath)) {
            packages.set(packagePath, { packageParts, "services": [], "messages": [], "enums": [] });
        }
        const bucket = packages.get(packagePath);
        const imports = new Set();
        let definition;
        if (unit.kind === "service") definition = renderService(unit, packageParts, imports);
        else if (unit.kind === "message") {
            definition = renderMessage(unit, packageParts, units, imports, nestedByParent);
        }
        else if (unit.kind === "enum") definition = renderEnum(unit);
        bucket[`${unit.kind}s`].push({ definition, imports });
    }

    let fileCount = 0;
    for (const [, bucket] of [...packages].sort(([a], [b]) => a.localeCompare(b))) {
        const imports = new Set();
        for (const entry of [...bucket.services, ...bucket.messages, ...bucket.enums]) {
            for (const importPath of entry.imports) imports.add(importPath);
        }
        const sections = [
            "syntax = \"proto3\";",
            "",
            `package ${bucket.packageParts.join(".")};`,
        ];
        if (imports.size > 0) {
            sections.push("");
            for (const importPath of [...imports].sort()) sections.push(`import "${importPath}";`);
        }
        for (const key of ["services", "messages", "enums"]) {
            for (const entry of bucket[key].sort((a, b) => a.definition.localeCompare(b.definition))) {
                sections.push("", entry.definition);
            }
        }
        const outPath = join(outputRoot, protoPathForPackage(bucket.packageParts));
        await mkdir(join(outPath, ".."), { "recursive": true });
        await writeFile(outPath, `${sections.join("\n")}\n`, "utf8");
        fileCount++;
    }
    console.log(`扫描 ${files.length} 个 smali 文件，生成 ${fileCount} 个 proto 文件到 ${outputRoot}`);
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
