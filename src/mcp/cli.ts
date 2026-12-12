#!/usr/bin/env node

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";

import { createTaskStatusMcpServer } from "./task-status.js";

const usage = "Uso: eleazar-mcp --control-room-dir <caminho absoluto> --project-id <UUID> --task-id <UUID>";

try {
  const { values } = parseArgs({
    strict: true,
    options: {
      "control-room-dir": { type: "string" },
      "project-id": { type: "string" },
      "task-id": { type: "string" }
    }
  });
  const dir = values["control-room-dir"];
  const projectId = values["project-id"];
  const taskId = values["task-id"];
  if (!dir || !isLocalAbsoluteDirectory(dir) || !projectId || !taskId ||
      !z.uuid().safeParse(projectId).success || !z.uuid().safeParse(taskId).success) {
    throw new Error("Invalid operator configuration");
  }
  const server = createTaskStatusMcpServer({
    databasePath: join(dir, ".eleazar", "control-room.sqlite"), projectId, taskId
  });
  await server.connect(new StdioServerTransport());
} catch {
  // stdout is reserved for MCP protocol messages, even on startup failure.
  console.error(usage);
  process.exitCode = 1;
}

function isLocalAbsoluteDirectory(path: string): boolean {
  // Windows UNC, device namespaces, and drive-relative paths are not local install directories.
  return isAbsolute(path) && (process.platform !== "win32" || /^[a-z]:[\\/]/i.test(path));
}
