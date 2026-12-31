// Names that upstream takes from `@types/bun`. openzca runs on Node.js only.
declare const Bun: unknown;
type Timer = ReturnType<typeof setTimeout>;

// `clearTimeout` accepts the deprecated `NodeJS.Timer` in upstream's older `@types/node`. Adding the members here
// keeps src/apis/loginQR.ts byte for byte the file of upstream v2.2.0 and v2.4.0.
declare namespace NodeJS {
  interface Timer {
    close(): this;
    _onTimeout(...args: any[]): void;
    [Symbol.dispose](): void;
  }
}
