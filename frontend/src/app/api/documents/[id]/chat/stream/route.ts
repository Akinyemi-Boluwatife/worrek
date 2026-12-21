import { proxyDocumentChat } from "@/_lib/chatProxy";

export const maxDuration = 120;

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return proxyDocumentChat(request, id, "/stream");
}
