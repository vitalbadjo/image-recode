// The one function of react-dom the tests use; its full types are a separate package.
declare module 'react-dom/server' {
  import type { ReactNode } from 'react';
  export function renderToString(node: ReactNode): string;
}

declare module 'react-dom/client' {
  import type { ReactNode } from 'react';
  export function createRoot(container: object): { render(node: ReactNode): void; unmount(): void };
}
