import Smali from "tree-sitter-smali";
import { runParse } from "./depends/parse.js";

runParse({
    "language": Smali,
    "kind": "smali",
    "scriptName": "parse-smali.js",
});
