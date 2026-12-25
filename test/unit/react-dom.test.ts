// The hooks in a real React renderer, on a document made of plain objects:
// what happens when React cleans the hook's effect up and runs it again
// while a conversion is running (StrictMode in development does that).

import assert from 'node:assert/strict';
import { test } from 'node:test';

class FakeNode {
  nodeType: number;
  nodeName: string;
  tagName: string;
  childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  ownerDocument: unknown;
  textContent = '';
  nodeValue = '';
  style: Record<string, string> = {};
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  constructor(type: number, name: string, owner: unknown) {
    this.nodeType = type;
    this.nodeName = this.tagName = name.toUpperCase();
    this.ownerDocument = owner;
  }
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): FakeNode | null {
    return this.childNodes.at(-1) ?? null;
  }
  get nextSibling(): FakeNode | null {
    const siblings = this.parentNode?.childNodes;
    return siblings ? (siblings[siblings.indexOf(this) + 1] ?? null) : null;
  }
  appendChild(child: FakeNode): FakeNode {
    return this.insertBefore(child, null);
  }
  insertBefore(child: FakeNode, before: FakeNode | null): FakeNode {
    child.parentNode?.removeChild(child);
    this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, child);
    child.parentNode = this;
    return child;
  }
  removeChild(child: FakeNode): FakeNode {
    const index = this.childNodes.indexOf(child);
    if (index >= 0) this.childNodes.splice(index, 1);
    child.parentNode = null;
    return child;
  }
  setAttribute(): void {}
  removeAttribute(): void {}
  addEventListener(): void {}
  removeEventListener(): void {}
  get text(): string {
    if (this.nodeType === 3) return this.nodeValue;
    return this.childNodes.length ? this.childNodes.map((child) => child.text).join('') : this.textContent;
  }
}

const page: Record<string, unknown> = {
  nodeType: 9,
  nodeName: '#document',
  createElement: (name: string) => new FakeNode(1, name, page),
  createElementNS: (_: string, name: string) => new FakeNode(1, name, page),
  createTextNode: (text: string) => Object.assign(new FakeNode(3, '#text', page), { nodeValue: text }),
  createComment: () => new FakeNode(8, '#comment', page),
  addEventListener() {},
  removeEventListener() {},
};
const scope = globalThis as Record<string, unknown>;
page.defaultView = scope;
page.documentElement = new FakeNode(1, 'html', page);
page.body = new FakeNode(1, 'body', page);
page.activeElement = page.body;
Object.assign(scope, { window: scope, document: page, HTMLElement: FakeNode, HTMLIFrameElement: class {}, IS_REACT_ACT_ENVIRONMENT: true });

// After the globals: React looks for a document when it is loaded.
const { StrictMode, act, createElement, useEffect, useRef } = await import('react');
const { createRoot } = await import('react-dom/client');
const { useConvertImage, useConvertImages } = await import('../../src/react.ts');

/** A decoder that never answers keeps a conversion running until it is cancelled. */
const hang = (): void => void (scope.createImageBitmap = () => new Promise(() => undefined));
const file = new Blob([new Uint8Array([1, 2, 3])]);
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

for (const [name, useHook, start] of [
  ['useConvertImage', useConvertImage, (hook: ReturnType<typeof useConvertImage>) => hook.convert(file, { to: 'webp' })],
  ['useConvertImages', useConvertImages, (hook: ReturnType<typeof useConvertImages>) => hook.convert([file], { to: 'webp' })],
] as const) {
  test(`${name}: an effect that React runs twice does not leave the status at 'converting'`, async () => {
    hang();
    let seen: { status: string; cancel(): void } | undefined;
    // Starts a conversion once, when the component appears.
    const StartsOnce = (): ReturnType<typeof createElement> => {
      const hook = useHook();
      seen = hook;
      const started = useRef(false);
      const { convert } = hook;
      useEffect(() => {
        if (started.current) return;
        started.current = true;
        void (start as (h: typeof hook) => unknown)(hook);
      }, [convert]);
      return createElement('p', null, hook.status);
    };
    const container = new FakeNode(1, 'div', page);
    const root = createRoot(container);
    // StrictMode mounts, cleans up (which cancels the conversion) and mounts again.
    await act(async () => root.render(createElement(StrictMode, null, createElement(StartsOnce))));
    await act(() => wait(20));
    assert.equal(container.text, 'idle');
    assert.equal(seen?.status, 'idle');

    // A conversion started by hand afterwards is shown and can be cancelled.
    await act(async () => void (start as (h: NonNullable<typeof seen>) => unknown)(seen as never));
    assert.equal(container.text, 'converting');
    await act(async () => seen?.cancel());
    assert.equal(container.text, 'idle');
    await act(async () => root.unmount());
  });
}
