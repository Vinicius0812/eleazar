import { useEffect, useState } from "react";

import type { GoalAttention } from "../../../../src/core/goal-delivery-types.js";
import type { ControlRoomClient } from "./contracts.js";

const pollMs = 15_000;

/** Goals waiting for the operator. Null until the first answer; a failed reading keeps the previous one. It also reads while hidden, for the notices. */
export function useGoalAttention(client: ControlRoomClient, revision: number): GoalAttention[] | null {
  const [items, setItems] = useState<GoalAttention[] | null>(null);
  const api = client.goals;
  useEffect(() => {
    if (!api) return;
    let current = true;
    let timer: number | undefined;
    async function read() {
      try {
        const next = await api!.attention();
        if (current) setItems((known) => JSON.stringify(known) === JSON.stringify(next) ? known : next);
      } catch { /* The page of the goals tells the failure. */ }
      if (current) timer = window.setTimeout(() => void read(), pollMs);
    }
    void read();
    return () => { current = false; window.clearTimeout(timer); };
  }, [api, revision]);
  return items;
}
