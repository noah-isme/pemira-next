import { describe, expect, it } from "vitest";
import { IdMap, envelopeOf, maskString, normalizePath, normalizeValue } from "./lib/normalize";

const opts = () => ({ ids: new IdMap(), origins: ["http://127.0.0.1:55434"] });

describe("normalizeValue", () => {
  it("renumbers generated ids by first appearance and keeps seeded ids", () => {
    const o = opts();
    const a = normalizeValue({ id: 1004, election_id: 1, voter_id: 1007, items: [{ id: 1007 }, { id: 3 }] }, o);
    expect(a).toEqual({ id: "<id:1>", election_id: 1, voter_id: "<id:2>", items: [{ id: "<id:2>" }, { id: 3 }] });
    // The same map continues across responses of one run.
    expect(normalizeValue({ candidate_id: 1004 }, o)).toEqual({ candidate_id: "<id:1>" });
  });

  it("does not touch non-id numbers", () => {
    expect(normalizeValue({ total_votes: 1500, capacity: 2000 }, opts())).toEqual({ total_votes: 1500, capacity: 2000 });
  });

  it("masks timestamps anywhere in strings, keeps null", () => {
    const v = normalizeValue(
      { created_at: "2026-12-20T15:28:39.012345678Z", voted_at: null, msg: "dibuka 2026-12-21 08:00:00 +0700 WIB", d: "2026-12-20" },
      opts(),
    );
    expect(v).toEqual({ created_at: "<ts>", voted_at: null, msg: "dibuka <ts>", d: "<ts>" });
  });

  it("masks tokens, hashes, uuids and stub origins", () => {
    const o = opts();
    const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOjF9.c2lnbmF0dXJlLXNpZ25hdHVyZQ";
    const v = normalizeValue(
      {
        access_token: jwt,
        token: "vt_0123456789abcdef01234567",
        qr: "vqr_1ec2b37c_1_2",
        hash: "$2a$12$3ZwAviyTqXcZwULRO45VvOmTlYZfXCJXZidPPDCzB4t6ud6rWw4Ja",
        media_id: "75d94926-19e1-465e-9288-e75fa00d6db6",
        again: "75D94926-19E1-465E-9288-E75FA00D6DB6",
        url: "http://127.0.0.1:55434/storage/v1/object/public/media/x.png",
        cand: "CAND1004-VMfW1wSaQHTZ",
        seededCand: "CAND01-BHWivNaAkpn-",
      },
      o,
    );
    expect(v).toEqual({
      access_token: "<jwt>",
      token: "vt_<hex:24>",
      qr: "vqr_<hex:8>_1_2",
      hash: "<bcrypt>",
      media_id: "<uuid:1>",
      again: "<uuid:1>",
      url: "<origin>/storage/v1/object/public/media/x.png",
      cand: "CAND<id:1>-<rand:12>",
      seededCand: "CAND01-<rand:12>",
    });
  });

  it("masks hour buckets only under hour-like keys", () => {
    expect(normalizeValue({ hour: "14:00", open_time: "08:00" }, opts())).toEqual({ hour: "<hh:00>", open_time: "08:00" });
  });

  it("masks timestamp-valued object keys", () => {
    expect(normalizeValue({ "2026-12-20": 3 }, opts())).toEqual({ "<ts>": 3 });
  });
});

describe("normalizePath", () => {
  it("masks generated ids and uuids in path segments and cache busters", () => {
    const o = opts();
    expect(normalizePath("/admin/candidates/1000/media/75d94926-19e1-465e-9288-e75fa00d6db6?_t=99&election_id=1", o)).toBe(
      "/admin/candidates/<id:1>/media/<uuid:1>?_t=<cachebuster>&election_id=1",
    );
    expect(normalizePath("/elections/1/candidates/3", o)).toBe("/elections/1/candidates/3");
  });
});

describe("envelopeOf / maskString", () => {
  it("classifies the Go envelopes", () => {
    expect(envelopeOf({ data: [] })).toBe("success{data}");
    expect(envelopeOf({ code: "X", message: "m" })).toBe("error{code,message}");
    expect(envelopeOf({ success: true, message: "m" })).toBe("other{message,success}");
    expect(envelopeOf("404 page not found")).toBe("non-object");
  });
  it("leaves ordinary text alone", () => {
    expect(maskString("Mahasiswa Contoh Satu", opts())).toBe("Mahasiswa Contoh Satu");
    expect(maskString("fixture-tps-qr-0001", opts())).toBe("fixture-tps-qr-0001");
  });
});
