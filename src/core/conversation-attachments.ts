import { randomUUID } from "node:crypto";

export type ImageMime = "image/png" | "image/jpeg" | "image/webp";
export interface AgentImage { mimeType: ImageMime; data: string }
export interface ImageUpload extends AgentImage { name: string }
export interface ConversationAttachment { id: string; name: string; mimeType: ImageMime; size: number }
export interface ConversationImage extends ConversationAttachment { bytes: Buffer }

export const maxImages = 4;
export const maxImageBytes = 4 * 1024 * 1024;
export const maxTurnImageBytes = 12 * 1024 * 1024;
export const maxMessageBodyBytes = Math.ceil(maxTurnImageBytes * 4 / 3) + 250_000;

function invalid(message: string, statusCode = 400): never {
  throw Object.assign(new Error(message), { statusCode });
}

export function parseImages(input: unknown): ConversationImage[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > maxImages) invalid("Envie no máximo quatro imagens por mensagem.");
  let total = 0;
  return input.map((value) => {
    if (!value || typeof value !== "object") invalid("Imagem inválida.");
    const { mimeType, name, data } = value as Record<string, unknown>;
    if (mimeType !== "image/png" && mimeType !== "image/jpeg" && mimeType !== "image/webp") invalid("Use imagens PNG, JPEG ou WebP.");
    if (typeof data !== "string" || !data.length || data.length % 4 !== 0 || data.length > Math.ceil(maxImageBytes / 3) * 4) invalid("Cada imagem deve ter até 4 MiB.", 413);
    const bytes = Buffer.from(data, "base64");
    if (bytes.toString("base64") !== data) invalid("Dados da imagem inválidos.");
    if (bytes.length > maxImageBytes || (total += bytes.length) > maxTurnImageBytes) invalid("As imagens devem ocupar até 12 MiB no total e 4 MiB cada.", 413);
    const matches = mimeType === "image/png"
      ? bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
      : mimeType === "image/jpeg"
        ? bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))
        : bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP";
    if (!matches) invalid("O conteúdo da imagem não corresponde ao formato declarado.");
    const label = typeof name === "string" ? name.split(/[\\/]/u).at(-1)?.replace(/[\u0000-\u001f\u007f]/gu, "").trim().slice(0, 120) : "";
    return { id: randomUUID(), name: label || "Imagem", mimeType, size: bytes.length, bytes };
  });
}

export const agentImage = (image: ConversationImage): AgentImage => ({ mimeType: image.mimeType, data: image.bytes.toString("base64") });
export const attachmentMetadata = ({ id, name, mimeType, size }: ConversationImage): ConversationAttachment => ({ id, name, mimeType, size });
