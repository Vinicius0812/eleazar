import { useEffect, useState } from "react";
import type { AreaTasks, ControlRoomClient, ProjectArea } from "../services/contracts.js";

export function useChatArea(client: ControlRoomClient, projectId: string | null, areaId: string | null, watchTasks: boolean) {
  const [catalog, setCatalog] = useState<{ projectId: string; areas: ProjectArea[]; error: string } | null>(null);
  const [result, setResult] = useState<{ areaId: string; data: AreaTasks; error: string } | null>(null);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!projectId || !client.listProjectAreas) return;
    let live = true;
    void client.listProjectAreas(projectId).then((areas) => {
      if (live) setCatalog({ projectId, areas: areas.filter((row) => row.projectId === projectId), error: "" });
    }).catch((error) => {
      if (live) setCatalog({ projectId, areas: [], error: error instanceof Error ? error.message : "Não foi possível carregar as áreas." });
    });
    return () => { live = false; };
  }, [client, projectId, version]);

  useEffect(() => {
    if (!projectId || !areaId || !watchTasks || !client.getAreaTasks) return;
    let live = true;
    let timer: number | undefined;
    const load = async () => {
      try {
        const data = await client.getAreaTasks!({ projectId, areaId });
        if (!live) return;
        const tasks = data.tasks.filter((task) => task.areaId === areaId && task.projectId === projectId);
        setResult({ areaId, data: { tasks, runs: data.runs.filter((run) => tasks.some((task) => task.id === run.taskId)) }, error: "" });
      } catch (error) {
        if (live) setResult({ areaId, data: { tasks: [], runs: [] }, error: error instanceof Error ? error.message : "Não foi possível carregar as tarefas da Área." });
      } finally { if (live) timer = window.setTimeout(() => void load(), 2_500); }
    };
    void load();
    return () => { live = false; window.clearTimeout(timer); };
  }, [client, projectId, areaId, watchTasks, version]);

  const active = catalog?.projectId === projectId ? catalog : null;
  const areas = active?.areas ?? [];
  const matched = result?.areaId === areaId ? result : null;
  return { areas, area: areas.find((row) => row.id === areaId), tasks: matched?.data.tasks ?? [], runs: matched?.data.runs ?? [],
    error: active?.error ?? "", taskError: matched?.error ?? "", loading: Boolean(projectId && client.listProjectAreas && !active),
    reload: () => setVersion((previous) => previous + 1),
    acceptCreated: (row: ProjectArea) => setCatalog((previous) => ({
      projectId: row.projectId, areas: [...(previous?.projectId === row.projectId ? previous.areas : []).filter((item) => item.id !== row.id), row], error: ""
    }))
  };
}