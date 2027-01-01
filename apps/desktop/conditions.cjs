// Tells the local server of this app what only the desktop knows: that the computer is going to sleep, came back, or
// lost the network. It decides nothing: the server pauses its own work, and nothing goes on by itself.

/** `send` delivers one event to the server. `online` is the reading of the system, which never proves that a provider answers. */
function createConditions({ send, online, everyMs = 5000 }) {
  let timer, asleep = false, told = null, previous = null;

  const tell = event => { send({ type: "eleazar:host", event }); };

  /** Two equal readings in a row, because changing networks drops the connection for a moment. */
  function read() {
    let current;
    try { current = online() === true; } catch { return; }
    if (current === previous && current !== told) {
      told = current;
      tell(current ? "online" : "offline");
    }
    previous = current;
  }

  return {
    watch() {
      if (timer) return;
      read();
      timer = setInterval(read, everyMs);
      timer.unref?.();
    },
    /** A new server knows nothing of what was told to the previous one. */
    serverReady() {
      if (told !== null) tell(told ? "online" : "offline");
      if (asleep) tell("suspend");
    },
    suspend() {
      if (asleep) return;
      asleep = true;
      tell("suspend");
    },
    /** Windows may report the return more than once, or only when the screen is unlocked. */
    resume() {
      if (!asleep) return;
      asleep = false;
      previous = null; // the network takes a moment to come back
      tell("resume");
    },
    stop() {
      clearInterval(timer);
      timer = undefined;
    }
  };
}

module.exports = { createConditions };
