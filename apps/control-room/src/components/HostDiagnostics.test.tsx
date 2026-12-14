import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import type { ControlRoomClient, HostConnection } from "../services/contracts.js";
import { HostDiagnostics, useHostDiagnostics } from "./HostDiagnostics.js";

it("shows an actionable legacy notice, rechecks compatibility and keeps maintenance disabled while busy", async () => {
  const ready = (busy: string[]): HostConnection => ({ state: "ready", info: {
    protocolVersion: 1, nodeVersion: "24.14.0", instanceId: "test-host", capabilities: ["mutations", "backup", "restart"], busy, automaticBackupHours: 24
  } });
  const checkHost = vi.fn<() => Promise<HostConnection>>()
    .mockResolvedValueOnce({ state: "legacy" })
    .mockResolvedValueOnce(ready(["terminais abertos"]))
    .mockResolvedValue(ready([]));
  const backupHost = vi.fn(async () => ({ path: "pasta-de-teste", createdAt: "2026-12-14", attachments: 2 }));
  const restartHost = vi.fn(async () => {});
  const client = { checkHost, backupHost, restartHost } as unknown as ControlRoomClient;
  const reconnect = vi.fn();
  function Panel() {
    const host = useHostDiagnostics(client, true, reconnect);
    return <HostDiagnostics host={host} detailed />;
  }
  render(<Panel />);
  expect(await screen.findByText(/servidor local é de uma versão anterior/)).toHaveTextContent("npm run control-room");
  expect(screen.queryByRole("button", { name: "Criar backup local" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Consultar novamente" }));
  expect(await screen.findByText(/terminais abertos/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Reiniciar servidor local" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Criar backup local" })).toBeDisabled();
  expect(screen.getByText(/backup automático a cada 24 h/i)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Consultar novamente" }));
  expect(await screen.findByText("Servidor disponível.")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Criar backup local" }));
  expect(await screen.findByText("Backup local criado e verificado.")).toBeInTheDocument();
  expect(screen.getByText("pasta-de-teste")).toBeInTheDocument();
  expect(reconnect).toHaveBeenCalledTimes(2);
  expect(restartHost).not.toHaveBeenCalled();
});
