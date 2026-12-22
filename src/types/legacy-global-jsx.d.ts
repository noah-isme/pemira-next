// Legacy shim: the copied Vite SPA uses the global `JSX` namespace (e.g. `(): JSX.Element`), which
// @types/react 19 no longer declares. Re-expose React's JSX namespace globally so the copied code
// typechecks unchanged. Remove once the pages are ported to `React.JSX` / inferred return types.
import type { JSX as ReactJSX } from "react";

declare global {
  namespace JSX {
    type Element = ReactJSX.Element;
    type ElementType = ReactJSX.ElementType;
    type IntrinsicElements = ReactJSX.IntrinsicElements;
  }
}

export {};
