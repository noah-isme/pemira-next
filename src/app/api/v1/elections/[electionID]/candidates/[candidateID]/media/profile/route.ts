import { idParam, mapCandidateErrors } from "@/server/candidate/http";
import { getPublicCandidatePhoto } from "@/server/candidate/public";
import { publicShort, route } from "@/server/http";

// Port of `GET /elections/{electionID}/candidates/{candidateID}/media/profile` (pemira-api/internal/candidate/
// http_handler.go GetPublicProfileMedia): the profile photo of a published candidate, proxied from the media
// bucket. Public, cached at the CDN (a photo changes rarely; a poll must not cost an invocation).
export const dynamic = "force-dynamic";

export const GET = route<{ electionID: string; candidateID: string }>(
  async (_req, { params }) => {
    const electionId = idParam(params.electionID, "electionID");
    const candidateId = idParam(params.candidateID, "candidateID");
    const photo = await mapCandidateErrors(() => getPublicCandidatePhoto(electionId, candidateId));
    return new Response(photo.body, {
      status: 200,
      headers: {
        "Content-Type": photo.contentType,
        "Content-Length": String(photo.body.byteLength),
        "X-Content-Type-Options": "nosniff",
      },
    });
  },
  { cache: publicShort(60, 300) },
);
