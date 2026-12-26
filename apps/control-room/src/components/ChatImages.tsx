import { useEffect, useId, useRef, useState } from "react";
import { Image as ImageIcon, X } from "lucide-react";
import type { ConversationAttachment, ConversationImageType, ConversationSendContext } from "../services/contracts.js";

import "./chat-composer.css";

const maxSize = 4 * 1024 * 1024;
const maxTotal = 12 * 1024 * 1024;
const supported = ["image/png", "image/jpeg", "image/webp"] as const;

export const acceptedImages = supported.join(",");

export function validateChatImages(existing: readonly File[], incoming: readonly File[]): string | null {
  if (incoming.some((file) => !supported.some((type) => type === file.type))) return "Use imagens PNG, JPEG ou WebP.";
  if (existing.length + incoming.length > 4) return "Anexe no máximo quatro imagens por mensagem.";
  if (incoming.some((file) => file.size < 1 || file.size > maxSize)) return "Cada imagem precisa ter conteúdo e caber em 4 MiB.";
  if ([...existing, ...incoming].reduce((total, file) => total + file.size, 0) > maxTotal) return "O limite total de imagens é 12 MiB por mensagem.";
  return null;
}

export function readChatImage(file: File): Promise<NonNullable<ConversationSendContext["images"]>[number]> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Não foi possível ler a imagem. Anexe novamente."));
    reader.onload = () => {
      const data = typeof reader.result === "string" ? reader.result.split(",", 2)[1] : undefined;
      if (!data) reject(new Error("Não foi possível ler a imagem. Anexe novamente."));
      else resolve({ name: file.name, mimeType: file.type as ConversationImageType, data });
    };
    reader.readAsDataURL(file);
  });
}

export function ChatImagePreview({ file, disabled, onRemove }: { file: File; disabled: boolean; onRemove(): void }) {
  const [url, setUrl] = useState<string>();
  const dialog = useRef<HTMLDialogElement>(null);
  const labelId = useId();
  useEffect(() => {
    if (typeof URL.createObjectURL !== "function") return;
    const src = URL.createObjectURL(file);
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [file]);
  return <li className="chat-image-card">
    {url ? <button className="chat-image-open" type="button" aria-label={`Ampliar ${file.name || "imagem colada"}`} onClick={() => dialog.current?.showModal()}><img src={url} alt="" /></button> : <ImageIcon size={18} aria-hidden="true" />}
    <span>{file.name || "Imagem colada"}</span>
    <button className="icon-button" type="button" aria-label={`Remover ${file.name || "imagem colada"}`} disabled={disabled} onClick={onRemove}><X size={15} aria-hidden="true" /></button>
    {url && <dialog className="chat-image-dialog" ref={dialog} aria-labelledby={labelId}>
      <div><strong id={labelId}>{file.name || "Imagem colada"}</strong><button className="secondary" type="button" onClick={() => dialog.current?.close()}>Fechar</button></div>
      <img src={url} alt="Prévia da imagem anexada" />
    </dialog>}
  </li>;
}

export function SentChatImages({ images, url }: { images: readonly ConversationAttachment[]; url?(id: string): string }) {
  if (!images.length) return null;
  return <ul className="chat-image-list" aria-label="Imagens enviadas">{images.map((item) => <SentChatImage key={item.id} name={item.name} src={url?.(item.id)} />)}</ul>;
}

/** Enlarged inside the page: the desktop app never opens windows for local addresses. */
function SentChatImage({ name, src }: { name: string; src: string | undefined }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const labelId = useId();
  return <li className="chat-image-card">
    {src && <button className="chat-image-open" type="button" aria-label={`Ampliar ${name}`} onClick={() => dialog.current?.showModal()}><img src={src} alt="" loading="lazy" crossOrigin="anonymous" /></button>}
    <span>{name}</span>
    {src && <dialog className="chat-image-dialog" ref={dialog} aria-labelledby={labelId}>
      <div><strong id={labelId}>{name}</strong><button className="secondary" type="button" onClick={() => dialog.current?.close()}>Fechar</button></div>
      <img src={src} alt="Imagem enviada" loading="lazy" crossOrigin="anonymous" />
    </dialog>}
  </li>;
}
