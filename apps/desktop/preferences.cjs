// Local choices of the desktop shell, without Electron imports so they can be tested on their own.
// "Open with Windows" is not here: Windows itself keeps it, and a copy could disagree with the real state.
const nodeFs = require("node:fs");
const { dirname } = require("node:path");

const version = 1;

/** Only an explicit `true` turns something on, and starting hidden is impossible without the tray. */
function normalize(value) {
  const closeToTray = value?.closeToTray === true;
  return { closeToTray, startHidden: closeToTray && value.startHidden === true, notifications: value?.notifications === true };
}

/** A missing, broken or newer file means everything off. It is only replaced when the operator changes something. */
function openPreferences(path, fs = nodeFs) {
  let current = normalize(), problem = "";
  try {
    const stored = JSON.parse(fs.readFileSync(path, "utf8"));
    if (stored?.version !== version) throw Error("Versão desconhecida.");
    current = normalize(stored);
  } catch (error) {
    if (error.code !== "ENOENT") problem = "As preferências do aplicativo não puderam ser lidas. As opções de bandeja e de notificações estão desligadas.";
  }
  return {
    get: () => ({ ...current }),
    problem: () => problem,
    /** The choice only counts after it is on disk: a failure keeps the previous one in both places. */
    save(patch) {
      const next = normalize({ ...current, ...patch });
      const temporary = path + ".tmp";
      try {
        fs.mkdirSync(dirname(path), { recursive: true });
        fs.writeFileSync(temporary, JSON.stringify({ version, ...next }, null, 2) + "\n");
        fs.renameSync(temporary, path);
      } catch (error) {
        try { fs.rmSync(temporary, { force: true }); } catch { /* nothing else to undo */ }
        throw Error("Não foi possível gravar as preferências" + (error.code ? " (" + error.code + ")" : "") + ". Nada foi alterado.");
      }
      current = next;
      problem = "";
    }
  };
}

module.exports = { openPreferences };
