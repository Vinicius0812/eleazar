import { useEffect, useState } from "react";
import type { ControlRoomClient, ProjectArea } from "./contracts.js";

/** `version` reads the list again after an Area was linked or archived. */
export function useProjectAreas(client: ControlRoomClient, projectId: string | undefined, version = 0) {
  const [result, setResult] = useState<{ projectId: string; areas: ProjectArea[]; error: string }>();
  useEffect(() => {
    if (!projectId || !client.listProjectAreas) return;
    let current = true;
    void client.listProjectAreas(projectId).then((areas) => { if (current) setResult({ projectId, areas, error: "" }); },
      () => { if (current) setResult({ projectId, areas: [], error: "Não foi possível consultar as Áreas." }); });
    return () => { current = false; };
  }, [client, projectId, version]);
  return result?.projectId === projectId ? result : undefined;
}
