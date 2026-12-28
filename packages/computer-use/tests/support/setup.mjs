// Vitest setup.

// `fake-browser.mjs` exits once this process is gone. It cannot ask for its parent's pid itself: a parent that
// dies while the browser starts has already been replaced by the reaper.
process.env.FAKE_BROWSER_OWNER_PID = String(process.pid);
