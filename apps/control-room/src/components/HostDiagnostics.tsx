import { useEffect, useState } from "react";

import { controlRoomProtocolVersion, type ControlRoomBackupResult } from "../../../../src/core/control-room-host.js";
import type { ControlRoomClient, HostConnection } from "../services/contracts.js";

const restartHint = "Aguarde tarefas e respostas terminarem, feche os terminais do Eleazar e reinicie com npm run control-room.";

export function useHostDiagnostics(client: ControlRoomClient, inSettings: boolean, onReconnect: () => void) {
  const [connection, setConnection] = useState<HostConnection>();
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");
  const [backup, setBackup] = useState<ControlRoomBackupResult>();
  const check = client.checkHost;
  useEffect(() => {
    let alive = true;
    if (check) void check().then((result) => { if (alive) setConnection(result); });
    return () => { alive = false; };
  }, [check, inSettings]);

  async function act(operation: () => Promise<void>) {
    setPending(true);
    setNotice("");
    try { await operation(); }
    catch (error) { setNotice(error instanceof Error ? error.message : String(error)); }
    finally { setPending(false); }
  }

  const info = connection?.state === "ready" ? connection.info : undefined;
  const canRestart = info?.capabilities.includes("restart") && client.restartHost;
  const canBackup = info?.capabilities.includes("backup") && client.backupHost;
  const recheck = check && (() => void act(async () => {
    const next = await check();
    setConnection(next);
    if (next.state === "ready") onReconnect();
  }));
  const restart = check && canRestart && (() => {
    if (!window.confirm("Reiniciar o servidor local do Eleazar agora?")) return;
    void act(async () => {
      await canRestart();
      setNotice("Reiniciando o servidor local…");
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        const next = await check();
        if (next.state === "ready" && next.info.instanceId !== info?.instanceId) {
          setConnection(next);
          setNotice("Servidor local reiniciado.");
          onReconnect();
          return;
        }
      }
      setConnection(await check());
      throw new Error("Ainda não foi possível confirmar o reinício. Consulte novamente.");
    });
  });
  const createBackup = canBackup && (() => void act(async () => {
    setBackup(await canBackup());
    setNotice("Backup local criado e verificado.");
  }));
  return { connection, info, recheck, restart, createBackup, pending, notice, backup };
}

export function HostDiagnostics({ host, detailed, section }: { host: ReturnType<typeof useHostDiagnostics>; detailed: boolean; section?: "diagnostics" | "data" }) {
  const { connection, info, recheck, restart, createBackup, pending, notice, backup } = host;
  if (!recheck) return detailed && section ? <section className="settings-interface"><h2>{section === "data" ? "Dados e armazenamento" : "Diagnóstico do servidor local"}</h2><p>O servidor conectado não disponibiliza estes controles.</p></section> : null;
  if (!detailed && (!connection || connection.state === "ready")) return null;
  const diagnosis = connection?.state === "legacy" ? "O servidor local é de uma versão anterior. " + restartHint
    : connection?.state === "incompatible" ? `A API e a interface são de versões incompatíveis${connection.serverVersion === undefined ? "" : ` (API v${connection.serverVersion}, interface v${controlRoomProtocolVersion})`}. Abra ambas a partir da mesma versão do Eleazar. ${restartHint}`
    : connection?.state === "unreachable" ? "Não foi possível consultar o servidor local. Confira se o Eleazar está aberto e consulte novamente."
    : "Consultando o servidor local…";

  return <section className={detailed ? "settings-interface host-diagnostics" : "host-banner"} aria-label={section === "data" ? "Dados e armazenamento" : "Diagnóstico do servidor local"}>
    {section !== "data" && <><h2>Diagnóstico do servidor local</h2>
    {info ? <>
      <p>Interface v{controlRoomProtocolVersion} · API v{info.protocolVersion} · Node {info.nodeVersion}</p>
      <p>{info.busy.length ? `Em andamento: ${info.busy.join(", ")}.` : "Servidor disponível."}</p>
    </> : <p role="status">{diagnosis}</p>}
    <div className="host-diagnostics-actions">
      <button type="button" className="secondary" disabled={pending} onClick={recheck}>Consultar novamente</button>
      {restart && <button type="button" className="secondary" disabled={pending || Boolean(info?.busy.length)} onClick={restart}>Reiniciar servidor local</button>}
    </div></>}
    {detailed && section !== "diagnostics" && <>
      <h2>Dados e armazenamento</h2>
      <p>O backup copia o banco de dados e os anexos. Guarde a pasta de backup em um local privado.</p>
      {info && <p>{info.automaticBackupHours ? `Backup automático a cada ${info.automaticBackupHours} h quando o servidor está ocioso.`
        : "Backup automático desativado. Configure ELEAZAR_CONTROL_ROOM_BACKUP_HOURS ao iniciar o Eleazar."}</p>}
      {createBackup && <div><button type="button" className="secondary" disabled={pending || Boolean(info?.busy.length)} onClick={createBackup}>Criar backup local</button></div>}
      {backup && <p>Cópia salva em <code>{backup.path}</code> ({backup.attachments} anexos).</p>}
      <p>Verifique uma cópia com <code>npm run data -- verify &quot;&lt;pasta-do-backup&gt;&quot;</code>.</p>
      <p>Para restaurar, use <code>npm run data -- restore &quot;&lt;pasta-do-backup&gt;&quot; &quot;&lt;pasta-nova&gt;&quot;</code>.</p>
    </>}
    {notice && <p role="status">{notice}</p>}
  </section>;
}
