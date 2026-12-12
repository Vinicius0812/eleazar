import { useState } from "react";

export function TaskMcpDetails({ projectId, taskId }: { projectId: string; taskId: string }) {
  const [notice, setNotice] = useState<{ copied: boolean; text: string } | null>(null);

  async function copy() {
    const install = "<CAMINHO_ABSOLUTO_DO_ELEAZAR>";
    const args = [
      install + "/dist/src/mcp/cli.js",
      "--control-room-dir", install,
      "--project-id", projectId,
      "--task-id", taskId
    ];
    try {
      await navigator.clipboard.writeText(JSON.stringify(args, null, 2));
      setNotice({ copied: true, text: "Argumentos copiados. Troque o caminho de exemplo pela pasta do Eleazar." });
    } catch {
      setNotice({ copied: false, text: "Não consegui copiar. Os IDs abaixo podem ser copiados manualmente." });
    }
  }

  return (
    <details className="task-mcp">
      <summary>Consulta via MCP</summary>
      <div>
        <p className="task-side-empty">Use estes IDs em um cliente MCP local para consultar só o status desta tarefa. Nada é compartilhado ao copiar.</p>
        <dl>
          <div><dt>ID do projeto</dt><dd><code>{projectId}</code></dd></div>
          <div><dt>ID da tarefa</dt><dd><code>{taskId}</code></dd></div>
        </dl>
        <button type="button" className="text-button" onClick={() => void copy()}>Copiar argumentos MCP</button>
        {notice && <p className="task-side-empty" role={notice.copied ? "status" : "alert"}>{notice.text}</p>}
      </div>
    </details>
  );
}
