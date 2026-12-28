/**
 * Groups the items received in the same turn of the event loop, which for a stream are the events
 * of one network read, and hands them over together right after it.
 */
export function inBatches<T>(deliver: (items: T[]) => void): (item: T) => void {
  let waiting: T[] = [];
  return (item) => {
    waiting.push(item);
    if (waiting.length > 1) return;
    queueMicrotask(() => { const items = waiting; waiting = []; deliver(items); });
  };
}
