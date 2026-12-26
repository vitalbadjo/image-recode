// The same checks inside a worker: no document, no window.
import { runChecks } from '/test/browser/checks.js';

self.onmessage = async () => {
  try {
    self.postMessage({ results: await runChecks(), hasDocument: typeof document !== 'undefined' });
  } catch (error) {
    self.postMessage({ failed: String(error?.message ?? error) });
  }
};
