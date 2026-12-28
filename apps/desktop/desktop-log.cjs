// Local log of the desktop shell, without Electron imports so it can be tested on its own.
const { appendFileSync, mkdirSync, renameSync, rmSync, statSync } = require("node:fs");
const { dirname } = require("node:path");

const maxLine = 16000;

/**
 * Appends to `path` and keeps at most `files` files of about `maxBytes` each (`path`, `path.1`, ...).
 * Every text passes through `clean` before it is written. A log that cannot be written never stops the app.
 */
function createLog({ path, clean, maxBytes = 1000000, files = 3, now = () => new Date() }) {
  let size = 0;
  try { size = statSync(path).size; } catch { /* first use */ }
  function rotate() {
    rmSync(path + "." + (files - 1), { force: true });
    for (let index = files - 1; index > 0; index--) {
      try { renameSync(index === 1 ? path : path + "." + (index - 1), path + "." + index); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    size = 0;
  }
  return {
    path,
    write(source, text) {
      try {
        const safe = clean(text);
        if (!safe) return;
        const entry = Buffer.from(now().toISOString() + " [" + source + "] " + safe.replaceAll("\n", "\n  ") + "\n");
        mkdirSync(dirname(path), { recursive: true });
        if (size && size + entry.length > maxBytes) rotate();
        appendFileSync(path, entry);
        size += entry.length;
      } catch { /* full disk, no permission: the app goes on without the log */ }
    }
  };
}

/**
 * Hands over whole lines of a stream. A secret split between two chunks would escape the cleaning.
 * An endless line is cut after its last complete word, and the rest of it is dropped.
 */
function wholeLines(deliver) {
  let pending = "", cut = false;
  const emit = line => { if (!cut && line.trim()) deliver(line); cut = false; };
  return {
    push(chunk) {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop();
      for (const line of lines) emit(line);
      if (pending.length <= maxLine) return;
      if (!cut) deliver(pending.slice(0, maxLine).replace(/\S*$/, "") + "[linha cortada]");
      cut = true;
      pending = "";
    },
    end() { const line = pending; pending = ""; emit(line); }
  };
}

/** What the operator reads when the app cannot stay open: the cause first, then where to find the rest. */
function failureMessage({ step, cause, exit, output, logPath }) {
  const details = String(output ?? "").split("\n").map(line => line.trim())
    // Stack frames, source excerpts and the version line of an uncaught error explain nothing here.
    .filter(line => line && !/^(at |Node\.js v|\^+$|node:|file:)/.test(line)).slice(-4).join("\n").slice(-800);
  return ["Não foi possível manter o painel local aberto.",
    "Etapa: " + step + ".\nCausa: " + (cause || "erro sem descrição.") + (exit ? "\n" + exit : ""),
    ...(details ? ["Última saída de erro do servidor local:\n" + details] : []),
    "Registro completo: " + logPath].join("\n\n");
}

module.exports = { createLog, failureMessage, wholeLines };
