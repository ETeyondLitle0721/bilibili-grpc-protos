import Proto from "tree-sitter-proto";
import { runParse } from "./depends/parse.js";

delete Proto.nodeTypeInfo;
runParse({
    "language": Proto,
    "kind": "proto",
    "scriptName": "parse-proto.js",
});
