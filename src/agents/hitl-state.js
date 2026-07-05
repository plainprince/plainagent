// Shared human-in-the-loop state
let pendingFeedback = null;
let interruptRequested = false;
let stopRequested = false;
let directModeEnabled = false;

export function requestInterrupt() { interruptRequested = true; }

/**
 * True stop: the user wants to cancel the current run entirely (e.g. Escape
 * during feedback mode). waitForFeedback rejects on this so the agent's
 * awaiting tool call throws up to handleSubmit's catch block, which then
 * bails because isRunning.current is now false.
 */
export function requestStop() { stopRequested = true; }

export function injectFeedback(fb) { pendingFeedback = fb; interruptRequested = false; }

/**
 * Reset every interrupt flag at once. Called at the start of a new run and
 * also clears any pending stop request from a previous Escape press.
 */
export function clearInterrupt() {
  interruptRequested = false;
  stopRequested = false;
  pendingFeedback = null;
}

export function isInterruptRequested() { return interruptRequested; }
export function isStopRequested() { return stopRequested; }

/**
 * Enable direct mode feedback - when human_feedback is called without a TUI,
 * read from stdin to get the user's response.
 */
export function enableDirectModeFeedback() {
  directModeEnabled = true;
}

export function waitForFeedback() {
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (pendingFeedback !== null) {
        const fb = pendingFeedback;
        pendingFeedback = null;
        resolve(fb);
      } else if (stopRequested) {
        // User pressed Escape during feedback/clarification — caller must
        // propagate this up. The agent's tool call rejects and the run fails
        // out cleanly. handleSubmit's catch sees isRunning=false and bails.
        reject(new Error('user_stopped'));
      } else if (!interruptRequested) {
        resolve(null);
      } else if (directModeEnabled) {
        // Direct mode: read from stdin
        console.log('\n\x1b[33m[Human Feedback Needed]\x1b[0m');
        console.log('\x1b[36m(Please type your response below, then press Enter. Press Enter without typing anything to let it continue.)\x1b[0m');
        const stdin = process.stdin;
        const wasRaw = stdin.isRaw;
        if (stdin.setRawMode) stdin.setRawMode(false);

        let data = '';
        const onData = (chunk) => {
          data += chunk.toString();
          if (data.endsWith('\n')) {
            cleanup();
            const response = data.trim();
            if (response) {
              injectFeedback(response);
            } else {
              clearInterrupt();
            }
            resolve(response || null);
          }
        };
        const cleanup = () => {
          stdin.removeListener('data', onData);
          stdin.pause();
          if (wasRaw && stdin.setRawMode) stdin.setRawMode(true);
        };
        stdin.resume();
        stdin.on('data', onData);
      } else {
        setTimeout(poll, 200);
      }
    };
    poll();
  });
}
