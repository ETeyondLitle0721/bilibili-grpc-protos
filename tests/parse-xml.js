import Xml from "tree-sitter-xml";
import { runParse } from "./depends/parse.js";

runParse({
    "language": Xml,
    "kind": "xml",
    "scriptName": "parse-xml.js",
});
