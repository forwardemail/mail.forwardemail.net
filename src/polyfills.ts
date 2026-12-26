// Polyfills for older WebViews (Android API 30 / Chrome <85-116, iOS and Safari before 17.4)

if (typeof globalThis.structuredClone === 'undefined') {
  (globalThis as Record<string, unknown>).structuredClone = (obj: unknown) =>
    JSON.parse(JSON.stringify(obj));
}

if (typeof String.prototype.replaceAll === 'undefined') {
  String.prototype.replaceAll = function (
    this: string,
    search: string | RegExp,
    replacement: string,
  ): string {
    if (search instanceof RegExp) {
      if (!search.global) {
        throw new TypeError('String.prototype.replaceAll called with a non-global RegExp');
      }
      return this.replace(search, replacement);
    }
    return this.split(search).join(replacement);
  } as typeof String.prototype.replaceAll;
}

// The AI SDK joins its signals with this for every request, so without it the
// assistant answered nothing on an iPhone before iOS 17.4.
if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any !== 'function') {
  AbortSignal.any = (signals: Iterable<AbortSignal>): AbortSignal => {
    const controller = new AbortController();
    const list = [...signals];
    const stop = (event: Event) => finish(event.target as AbortSignal);
    const finish = (source: AbortSignal) => {
      list.forEach((signal) => signal.removeEventListener('abort', stop));
      controller.abort(source.reason);
    };
    const aborted = list.find((signal) => signal.aborted);
    if (aborted) finish(aborted);
    else list.forEach((signal) => signal.addEventListener('abort', stop));
    return controller.signal;
  };
}
