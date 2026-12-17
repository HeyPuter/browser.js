// The Rust tokenizer on its own, with upstream's `Tokenizer` interface, for
// upstream's Tokenizer.spec.ts. It drives the wasm module's `html_tok_*`
// exports (rewriter/wasm/src/html.rs), which only a debug build has, and hands
// the tokenizer's callbacks to `cbs` exactly as upstream's tokenizer calls
// them - stopping where it stops when a callback pauses it.
import { initWasm } from "../../../src/shared/rewriters/wasmInstance";
import { i32, input, inputLength, inputMode } from "../../../src/shared/htmlparser/wasm";

export enum QuoteType {
    NoValue = 0,
    Unquoted = 1,
    Single = 2,
    Double = 3,
}

export interface Callbacks {
    onattribdata(start: number, endIndex: number): void;
    onattribentity(codepoint: number): void;
    onattribend(quote: QuoteType, endIndex: number): void;
    onattribname(start: number, endIndex: number): void;
    oncdata(start: number, endIndex: number, endOffset: number): void;
    onclosetag(start: number, endIndex: number): void;
    oncomment(start: number, endIndex: number, endOffset: number): void;
    ondeclaration(start: number, endIndex: number): void;
    onend(): void;
    onopentagend(endIndex: number): void;
    onopentagname(start: number, endIndex: number): void;
    onprocessinginstruction(start: number, endIndex: number): void;
    onselfclosingtag(endIndex: number): void;
    ontext(start: number, endIndex: number): void;
    ontextentity(codepoint: number, endIndex: number): void;
    isInForeignContext?(): boolean;
    isScriptingEnabled?(): boolean;
}

interface TokenizerExports {
    html_tok_new(flags: number): number;
    html_tok_write(tokenizer: number, mode: number, length: number): void;
    html_tok_step(tokenizer: number): number;
    html_tok_end(tokenizer: number): void;
    html_tok_pause(tokenizer: number): void;
    html_tok_resume(tokenizer: number): number;
    html_tok_running(tokenizer: number): number;
    html_tok_reset(tokenizer: number): void;
}

/** `rewriter/html/src/recorder.rs`'s `callback`, with each one's arity. */
const callbacks: [keyof Callbacks, number][] = [
    ["onattribdata", 2],
    ["onattribentity", 1],
    ["onattribend", 2],
    ["onattribname", 2],
    ["oncdata", 3],
    ["onclosetag", 2],
    ["oncomment", 3],
    ["ondeclaration", 2],
    ["onend", 0],
    ["onopentagend", 1],
    ["onopentagname", 2],
    ["onprocessinginstruction", 2],
    ["onselfclosingtag", 1],
    ["ontext", 2],
    ["ontextentity", 2],
];

function exports(): TokenizerExports {
    const wasm = initWasm() as unknown as Partial<TokenizerExports>;
    if (!wasm.html_tok_new) {
        throw new Error(
            "the rewriter wasm has no html_tok_* exports: build it with the debug feature",
        );
    }
    return wasm as TokenizerExports;
}

export default class Tokenizer {
    private readonly wasm = exports();
    private readonly handle: number;

    constructor(
        {
            xmlMode = false,
            decodeEntities = true,
            recognizeSelfClosing = xmlMode,
        }: {
            xmlMode?: boolean;
            decodeEntities?: boolean;
            recognizeSelfClosing?: boolean;
        },
        private readonly cbs: Callbacks,
    ) {
        // the bits html.rs's `options()` reads for the tokenizer
        this.handle = this.wasm.html_tok_new(
            (xmlMode ? 1 : 0) |
                (decodeEntities ? 2 : 0) |
                (recognizeSelfClosing ? 4 : 0),
        );
    }

    get running(): boolean {
        return this.wasm.html_tok_running(this.handle) !== 0;
    }

    reset(): void {
        this.wasm.html_tok_reset(this.handle);
    }

    write(chunk: string): void {
        input(chunk);
        this.wasm.html_tok_write(this.handle, inputMode, inputLength);
        this.parse();
    }

    end(): void {
        this.wasm.html_tok_end(this.handle);
        this.dispatch();
    }

    pause(): void {
        this.wasm.html_tok_pause(this.handle);
    }

    resume(): void {
        if (this.wasm.html_tok_resume(this.handle)) this.parse();
    }

    private parse(): void {
        let done;
        do {
            done = this.wasm.html_tok_step(this.handle);
            this.dispatch();
        } while (!done);
    }

    private dispatch(): void {
        const memory = i32();
        const header = this.handle >> 2;
        let at = memory[header] >> 2;
        const end = at + memory[header + 1];
        const events: [keyof Callbacks, number[]][] = [];
        while (at < end) {
            const [name, arity] = callbacks[memory[at++]];
            events.push([name, Array.from(memory.subarray(at, at + arity))]);
            at += arity;
        }
        for (const [name, args] of events) {
            (this.cbs[name] as (...args: number[]) => void)(...args);
        }
    }
}
