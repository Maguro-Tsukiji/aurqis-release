/**
 * Runs `callback` with the next painted frame, or shortly after when nothing is
 * painted: a minimized or hidden window gets no animation frames, and paired
 * devices still follow the reply there. Returns a function that cancels it.
 */
export function onNextFrame(callback: () => void, fallbackMs = 200): () => void {
  const cancel = () => {
    cancelAnimationFrame(frame);
    clearTimeout(timer);
  };
  const run = () => {
    cancel();
    callback();
  };
  const frame = requestAnimationFrame(run);
  const timer = setTimeout(run, fallbackMs);
  return cancel;
}
