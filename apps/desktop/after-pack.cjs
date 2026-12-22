const { cpSync } = require("node:fs");
const { join } = require("node:path");

// electron-builder filters nested node_modules by default. Preserve the complete
// staged Node runtime, including the ACP adapters' private dependencies.
module.exports = ({ appOutDir }) => {
  cpSync(join(__dirname, "stage"), join(appOutDir, "resources/runtime"), {
    recursive: true, filter: (_path, destination) => !destination.endsWith(".log")
  });
};
