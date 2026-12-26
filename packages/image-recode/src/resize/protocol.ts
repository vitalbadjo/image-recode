// Message from the page to the resize worker.

export interface ResizeRequest {
  /** RGBA pixels; the buffer is transferred to the worker. */
  buffer: ArrayBuffer;
  /** Size of those pixels. */
  sw: number;
  sh: number;
  /** Size to make. */
  dw: number;
  dh: number;
}
