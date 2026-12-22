import "server-only";
import type { IssuedBatch } from "./activation";

const PER_CHUNK = 500;

/**
 * `{data: {batch_id, expires_at, issued, skipped, skipped_other_elections, codes}}`, written in pieces: Vercel caps a buffered answer at
 * 4.5 MB, which long names could reach, and a streamed one not. The transaction has committed before the first byte.
 */
export function batchResponse({ batchId, codes, skipped, otherElections }: IssuedBatch): Response {
  const head = JSON.stringify({ batch_id: batchId, expires_at: codes[0]?.expiresAt ?? null, issued: codes.length, skipped, skipped_other_elections: otherElections });
  function* pieces(): Generator<string> {
    yield `{"data":${head.slice(0, -1)},"codes":[`;
    for (let i = 0; i < codes.length; i += PER_CHUNK) {
      const items = codes.slice(i, i + PER_CHUNK).map((c) => JSON.stringify({ voter_id: c.voterId, identifier: c.identifier, name: c.name, code: c.code }));
      yield (i > 0 ? "," : "") + items.join(",");
    }
    yield "]}}";
  }
  const parts = pieces();
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = parts.next();
      if (next.done) controller.close();
      else controller.enqueue(encoder.encode(next.value));
    },
  });
  return new Response(body, { status: codes.length > 0 ? 201 : 200, headers: { "Content-Type": "application/json" } });
}
