// Parsed JSON is `unknown`, not `any`, and so is an element of an array `Array.isArray` found
// in it: every reader narrows what it read or goes through a parser (`core/parse.ts` for
// claude0's own files, `core/claude-formats.ts` for Claude Code's). The overloads declared
// here come first, so they win over the lib and bun-types `any` ones.
export {};

declare global {
  interface ArrayConstructor {
    isArray(arg: unknown): arg is unknown[];
  }
  interface JSON {
    parse(text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown): unknown;
  }
  interface Blob {
    json(): Promise<unknown>;
  }
  // lib.dom's Request and Response, which the default lib loads: bun-types defers to them.
  interface Body {
    json(): Promise<unknown>;
  }
}

declare module "bun" {
  namespace $ {
    interface ShellPromise {
      json(): Promise<unknown>;
    }
    interface ShellError {
      json(): unknown;
    }
    interface ShellOutput {
      json(): unknown;
    }
  }
}
