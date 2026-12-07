import { describe, expect, it } from "vitest";

import {
  decodeNodeFrame,
  encodeJsonPayload,
  encodeNodeFrame,
  NODE_FRAME_HEADER_BYTES,
  NODE_MAX_FRAME_PAYLOAD_BYTES,
  NODE_PROTOCOL_VERSION,
  nodeWsUrlFor,
  type NodeFrameKind,
} from "./protocol.ts";

describe("mend node wire protocol codec", () => {
  it("round-trips every multiplexed binary frame kind", () => {
    const kinds: ReadonlyArray<NodeFrameKind> = [
      "rpc-request",
      "rpc-response",
      "event",
      "control-open",
      "control-data",
      "control-close",
      "forward-open",
      "forward-data",
      "forward-close",
      "resource-datagram",
    ];
    for (const [index, kind] of kinds.entries()) {
      const payload = encodeJsonPayload({ kind, index });
      const encoded = encodeNodeFrame({ kind, streamId: index + 1, flags: 3, payload });
      expect(encoded.byteLength).toBe(NODE_FRAME_HEADER_BYTES + payload.byteLength);
      const decoded = decodeNodeFrame(encoded);
      expect(decoded.ok).toBe(true);
      if (decoded.ok) {
        expect(decoded.frame.kind).toBe(kind);
        expect(decoded.frame.streamId).toBe(index + 1);
        expect(decoded.frame.flags).toBe(3);
        expect(Buffer.from(decoded.frame.payload).equals(Buffer.from(payload))).toBe(true);
      }
    }
  });

  it("enforces the exact 4 MiB payload bound and rejects 4 MiB + 1", () => {
    const atLimit = new Uint8Array(NODE_MAX_FRAME_PAYLOAD_BYTES);
    atLimit[0] = 0xab;
    atLimit[atLimit.byteLength - 1] = 0xcd;
    const encoded = encodeNodeFrame({ kind: "control-data", streamId: 7, payload: atLimit });
    const decoded = decodeNodeFrame(encoded);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) {
      expect(decoded.frame.payload.byteLength).toBe(NODE_MAX_FRAME_PAYLOAD_BYTES);
      expect(decoded.frame.payload[0]).toBe(0xab);
      expect(decoded.frame.payload[decoded.frame.payload.byteLength - 1]).toBe(0xcd);
    }

    const overLimit = new Uint8Array(NODE_MAX_FRAME_PAYLOAD_BYTES + 1);
    expect(() =>
      encodeNodeFrame({ kind: "control-data", streamId: 7, payload: overLimit }),
    ).toThrow(RangeError);

    const rawOver = new Uint8Array(NODE_FRAME_HEADER_BYTES + NODE_MAX_FRAME_PAYLOAD_BYTES + 1);
    rawOver[0] = NODE_PROTOCOL_VERSION;
    rawOver[1] = 5;
    const decodedOver = decodeNodeFrame(rawOver);
    expect(decodedOver.ok).toBe(false);
    if (!decodedOver.ok) expect(decodedOver.error.reason).toBe("payload-too-large");
  });

  it("fails closed on truncated headers, unsupported version, and unknown kind", () => {
    const short = decodeNodeFrame(new Uint8Array(7));
    expect(short.ok).toBe(false);
    if (!short.ok) expect(short.error.reason).toBe("truncated-header");

    const badVer = new Uint8Array(NODE_FRAME_HEADER_BYTES);
    badVer[0] = 99;
    badVer[1] = 1;
    const badVerDecoded = decodeNodeFrame(badVer);
    expect(badVerDecoded.ok).toBe(false);
    if (!badVerDecoded.ok) expect(badVerDecoded.error.reason).toBe("unsupported-version");

    const badKind = new Uint8Array(NODE_FRAME_HEADER_BYTES);
    badKind[0] = NODE_PROTOCOL_VERSION;
    badKind[1] = 250;
    const badKindDecoded = decodeNodeFrame(badKind);
    expect(badKindDecoded.ok).toBe(false);
    if (!badKindDecoded.ok) expect(badKindDecoded.error.reason).toBe("unknown-kind");
  });

  it("maps HTTP(S) Mend base URLs to WS(S) node connect URLs", () => {
    expect(nodeWsUrlFor("https://mend.example.com/")).toBe(
      "wss://mend.example.com/api/nodes/connect",
    );
    expect(nodeWsUrlFor("http://127.0.0.1:3105")).toBe("ws://127.0.0.1:3105/api/nodes/connect");
  });
});
