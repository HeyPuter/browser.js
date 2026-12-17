// The HTML parser runs in the rewriter's wasm module, which `./cv build wasm`
// builds. Instantiated before any test, as the page realm instantiates it
// before any page script: hardening.spec.ts poisons the builtins afterwards.
import { readFileSync } from "node:fs";
import { initWasm, setWasm } from "../src/shared/rewriters/wasmInstance";

const path = new URL("../rewriter/wasm/out/wasm_bg.wasm", import.meta.url);
let bytes: Buffer;
try {
	bytes = readFileSync(path);
} catch (cause) {
	throw new Error(
		`no rewriter wasm at ${path.pathname}: run \`./cv build wasm\``,
		{
			cause,
		}
	);
}
setWasm(bytes);
initWasm();
