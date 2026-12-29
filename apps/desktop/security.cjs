// Decisions of the desktop shell, without Electron imports so they can be tested on their own.
const maxExternalUrl = 2000; // Windows refuses longer addresses.
const allowedPermissions = new Set(["notifications", "clipboard-sanitized-write"]);

/** Address that may leave the app for the system browser, or null. Only HTTPS, without embedded credentials. */
function externalUrl(value) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.href.length > maxExternalUrl) return null;
  return url.href;
}

/** Notices and copying text, for the local interface only. It cannot be framed (CSP), so its origin identifies it. */
function permissionAllowed(permission, requester, ui) {
  if (!allowedPermissions.has(permission)) return false;
  try { return new URL(requester).origin === ui; } catch { return false; }
}

/** A message of the app's own window, from its top frame, while it shows the local interface. */
function trustedSender(event, contents, ui) {
  const frame = event?.senderFrame;
  if (!contents || event.sender !== contents || !frame || frame.parent) return false;
  try { return new URL(frame.url).origin === ui; } catch { return false; }
}

/**
 * What closing the app would interrupt, from GET /host/status. A request in progress is only the interface reading
 * its own data. An answer that cannot be understood is reported as unknown, never as idle.
 */
function activeWork(status) {
  if (!status || !Array.isArray(status.busy) || !status.busy.every(item => typeof item === "string")) {
    return ["não foi possível confirmar se há trabalho em andamento"];
  }
  return status.busy.filter(item => item !== "requisições em andamento");
}

/**
 * End of a process output that can be shown in a terminal or build log: without the secrets of the environment,
 * common credential formats, the user's folder (`homes`) and terminal control codes.
 */
function safeOutput(text, env = {}, homes = []) {
  let safe = String(text ?? "");
  for (const [name, value] of Object.entries(env)) {
    if (value && value.length >= 6 && /key|token|secret|passw|credential|auth/i.test(name)) safe = safe.replaceAll(value, "***");
  }
  for (const home of homes) if (home) safe = safe.replaceAll(home, "~");
  return safe.replace(/\b(Bearer\s+|sk-|gh[a-z]_|github_pat_|AIza)[\w.~+/-]+/gi, "$1***")
    .replace(/\/\/[^\s/@]+@/g, "//***@")
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")
    .trim().slice(-4000);
}

module.exports = { activeWork, externalUrl, permissionAllowed, safeOutput, trustedSender };
