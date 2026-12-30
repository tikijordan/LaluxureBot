export function createKeyedSerialQueue() {
  const pendingByKey = new Map();

  return function enqueue(key, task) {
    const previous = pendingByKey.get(key) || Promise.resolve();
    const next = previous.catch(() => {}).then(task);
    pendingByKey.set(key, next);

    const clear = () => {
      if (pendingByKey.get(key) === next) pendingByKey.delete(key);
    };
    next.then(clear, clear);

    return next;
  };
}
