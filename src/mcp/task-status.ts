import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import Database from "better-sqlite3";
import { z } from "zod";

import { taskStatuses } from "../core/control-room.js";

export const taskStatusToolName = "eleazar_task_status";

interface TaskStatusScope {
  readonly databasePath: string;
  readonly projectId: string;
  readonly taskId: string;
}

const taskStatusSchema = z.strictObject({
  status: z.enum(taskStatuses),
  updatedAt: z.iso.datetime()
});

export function createTaskStatusMcpServer(scope: TaskStatusScope): McpServer {
  // Copy the operator's selection; no request argument can change it.
  const { databasePath, projectId, taskId } = scope;
  const server = new McpServer({ name: "eleazar-task-status", version: "0.1.0" });
  server.registerTool(taskStatusToolName, {
    description: "Read the current status of the single Eleazar task shared by the operator.",
    inputSchema: z.strictObject({}),
    outputSchema: taskStatusSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  }, () => {
    try {
      // Do not use the regular store constructor: it performs migrations and prunes images.
      const db = new Database(databasePath, { readonly: true, fileMustExist: true, timeout: 500 });
      let row: unknown;
      try {
        row = db.prepare("SELECT status, updated_at AS updatedAt FROM tasks WHERE project_id = ? AND id = ?")
          .get(projectId, taskId);
      } finally {
        db.close();
      }
      if (!row) return unavailable("A tarefa compartilhada não está disponível.");
      const result = taskStatusSchema.safeParse(row);
      if (!result.success) return unavailable("O status da tarefa compartilhada não está disponível.");
      return {
        structuredContent: result.data,
        content: [{ type: "text" as const, text: JSON.stringify(result.data) }]
      };
    } catch {
      // Never send SQLite diagnostics, local paths, or database details to the client.
      return unavailable("Não foi possível consultar a tarefa compartilhada.");
    }
  });
  return server;
}

function unavailable(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}
