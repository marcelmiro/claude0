// JSON.parse and a fetch Response's json() return `unknown`, not `any`, so an unchecked value
// can't flow into typed code.
export {};
declare global {
  interface JSON {
    parse(text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown): unknown;
  }
  interface Body {
    json(): Promise<unknown>;
  }
}
