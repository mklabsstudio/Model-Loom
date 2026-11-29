// Calls that come while a run is going share one more run after it (so each caller sees what changed before it
// asked) instead of starting their own: a burst of refreshes does the work twice, not once per call.
export function coalesce(run) {
  let current = null;
  let next = null;
  const start = () => (current = Promise.resolve().then(run).finally(() => { current = null; }));
  return () => {
    if (!current) return start();
    return (next ||= current.catch(() => {}).then(() => { next = null; return start(); }));
  };
}
