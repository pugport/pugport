'use strict';

// A frame that a navigation, a reload or a React remount has just replaced stays in `mainFrame.frames` for a moment;
// any getter on it (even `url`) then throws this. Slow machines hit that window often enough to fail a test.
const DISPOSED = /Render frame was disposed before WebFrameMain could be accessed/;

/** Whether an error only says the frame went away, so the caller should look the frame up again. */
function frameDisposed(error) {
  return DISPOSED.test(String(error?.message ?? error));
}

/** The live `about:srcdoc` child frames of a window, skipping frames disposed while they are being listed. */
function srcdocFrames(contents) {
  const found = [];
  let frames;
  try {
    frames = contents.mainFrame.frames;
  } catch (error) {
    if (frameDisposed(error)) return found;
    throw error;
  }
  for (const frame of frames)
    try {
      if (frame.url === 'about:srcdoc') found.push(frame);
    } catch (error) {
      if (!frameDisposed(error)) throw error;
    }
  return found;
}

/**
 * Runs `fn`, giving up after `ms`. A frame call in flight when a remount replaces its frame never settles, so an
 * unbounded call hangs the whole test until the outer kill instead of failing at the step that went wrong.
 */
async function bounded(fn, label, ms = 5000) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(fn),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(Object.assign(new Error(`Timed out at ${label}`), { code: 'E_FRAME_TIMEOUT' })),
          ms,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Whether an error is a `bounded` time-out, so a polling caller may simply try again. */
function timedOut(error) {
  return error?.code === 'E_FRAME_TIMEOUT';
}

module.exports = { bounded, frameDisposed, srcdocFrames, timedOut };
