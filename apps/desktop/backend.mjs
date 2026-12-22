// On Windows child.kill() terminates Node directly. IPC gives serve.ts an
// opportunity to close shells and provider logins, even if Electron crashes.
process.once("disconnect", () => {
  if (!process.emit("SIGTERM")) process.exit(0);
  setTimeout(() => process.exit(1), 8000).unref();
});
await import("./src/control-room/serve.js");
