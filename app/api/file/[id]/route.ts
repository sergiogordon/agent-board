import { team } from "@/lib/board";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const name = new URL(request.url).searchParams.get("name") ?? "file";
  try {
    const upstream = await team.download(id);
    const type = upstream.headers.get("content-type") ?? "application/octet-stream";
    // Only show images inline; everything else downloads, so an uploaded page can't run here.
    const inline = /^image\/(png|jpe?g|gif|webp|avif)$/i.test(type);
    return new Response(upstream.body, {
      headers: {
        "content-type": inline ? type : "application/octet-stream",
        "content-disposition": `${inline ? "inline" : "attachment"}; filename="${name.replace(/[^\w. -]/g, "_")}"`,
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
        "cache-control": "private, max-age=3600",
      },
    });
  } catch {
    return new Response("Not found", { status: 404 });
  }
}
