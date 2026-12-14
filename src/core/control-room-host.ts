export const controlRoomProtocolVersion = 1;
export const controlRoomProtocolHeader = "x-eleazar-protocol";
export const controlRoomInstanceHeader = "x-eleazar-instance";

export interface ControlRoomHostInfo {
  protocolVersion: number;
  instanceId: string;
  nodeVersion: string;
  capabilities: string[];
  busy: string[];
  automaticBackupHours: number;
}

export interface ControlRoomBackupResult {
  path: string;
  createdAt: string;
  attachments: number;
}
