// The wire format of Feishu's long connection, as read off the official SDK's Frame/Header
// encode functions: a protobuf `Frame` whose headers are key/value pairs and whose payload is
// the event JSON (or the pong JSON, or the ack JSON). Field numbers are the protocol; this file
// is a hand-written encoder/decoder for exactly these two messages and nothing more.
//
//   Frame   { 1: SeqID uint64, 2: LogID uint64, 3: service int32, 4: method int32,
//             5: headers repeated Header, 6: payloadEncoding string?, 7: payloadType string?,
//             8: payload bytes, 9: LogIDNew string? }
//   Header  { 1: key string, 2: value string }
//
// `method` is 0 for control frames (ping/pong) and 1 for data frames (events, and our acks).

const HEADER_KEY_TYPE = "type";
const HEADER_KEY_MESSAGE_ID = "message_id";
const HEADER_KEY_SUM = "sum";
const HEADER_KEY_SEQ = "seq";
const HEADER_KEY_TRACE_ID = "trace_id";
const HEADER_KEY_BIZ_RT = "biz_rt";
const HEADER_KEY_HANDSHAKE_STATUS = "handshake-status";
export const MESSAGE_EVENT = "event";
export const MESSAGE_PING = "ping";
export const MESSAGE_PONG = "pong";
export const METHOD_CONTROL = 0;
export const METHOD_DATA = 1;

// ---- protobuf primitives -------------------------------------------------------------------------

const varint = (value) => {
  let x = BigInt(value);
  const out = [];
  for (;;) {
    const byte = Number(x & 0x7fn);
    x >>= 7n;
    if (x === 0n) {
      out.push(byte);
      return out;
    }
    out.push(byte | 0x80);
  }
};
const lengthDelimited = (bytes) => [...varint(bytes.length), ...bytes];
/** A protobuf string field: tag (field number, wire type 2), length, UTF-8 bytes. */
const stringField = (field, text) => [...varint((field << 3) | 2), ...lengthDelimited([...Buffer.from(text, "utf8")])];

/** A protobuf reader over a buffer: field by field, values as BigInt / Buffer. */
function reader(buffer) {
  let pos = 0;
  const readVarint = () => {
    let value = 0n;
    let shift = 0n;
    for (;;) {
      const byte = buffer[pos++];
      value |= BigInt(byte & 0x7f) << shift;
      if (!(byte & 0x80)) return value;
      shift += 7n;
    }
  };
  const readBytes = () => {
    const length = Number(readVarint());
    const out = buffer.subarray(pos, pos + length);
    pos += length;
    return Buffer.from(out);
  };
  return {
    get done() {
      return pos >= buffer.length;
    },
    field() {
      const tag = Number(readVarint());
      return [tag >>> 3, tag & 7];
    },
    readVarint,
    readBytes,
    skip(wire) {
      if (wire === 0) readVarint();
      else if (wire === 2) readBytes();
      else if (wire === 1) pos += 8;
      else if (wire === 5) pos += 4;
      else throw new Error(`unsupported protobuf wire type ${wire}`);
    },
  };
}

// ---- encode ---------------------------------------------------------------------------------------

function headerEntry(key, value) {
  const inner = [...stringField(1, key), ...stringField(2, value)];
  return [...varint((5 << 3) | 2), ...lengthDelimited(inner)]; // field 5, wire 2
}

/** Encodes a Frame. `payload` is a Buffer or null; headers is an array of {key, value}. */
export function encodeFrame({ SeqID = 0, LogID = 0, service = 0, method = 0, headers = [], payload = null }) {
  const out = [
    0x08, ...varint(SeqID), // field 1, varint
    0x10, ...varint(LogID), // field 2, varint
    0x18, ...varint(service), // field 3, varint
    0x20, ...varint(method), // field 4, varint
  ];
  for (const { key, value } of headers) out.push(...headerEntry(key, value));
  if (payload) out.push(0x42, ...lengthDelimited([...payload])); // field 8, bytes
  return Buffer.from(out);
}

// ---- decode ---------------------------------------------------------------------------------------

/** Decodes a Frame; unknown fields are skipped so the server may add them. */
export function decodeFrame(buffer) {
  const r = reader(buffer);
  const frame = { SeqID: 0, LogID: 0, service: 0, method: 0, headers: [] };
  while (!r.done) {
    const [field, wire] = r.field();
    if (field === 1) frame.SeqID = Number(r.readVarint());
    else if (field === 2) frame.LogID = Number(r.readVarint());
    else if (field === 3) frame.service = Number(r.readVarint());
    else if (field === 4) frame.method = Number(r.readVarint());
    else if (field === 5) {
      const header = reader(r.readBytes());
      const entry = { key: "", value: "" };
      while (!header.done) {
        const [name] = header.field();
        if (name === 1) entry.key = header.readBytes().toString("utf8");
        else if (name === 2) entry.value = header.readBytes().toString("utf8");
        else header.skip(wire);
      }
      frame.headers.push(entry);
    } else if (field === 8) frame.payload = r.readBytes();
    else r.skip(wire);
  }
  frame.headerMap = Object.fromEntries(frame.headers.map((entry) => [entry.key, entry.value]));
  return frame;
}

/**
 * The frame that acknowledges an event: same frame, plus how long it took, payload {code}.
 *
 * A card button's answer is carried in the same frame (see the official SDK's WSClient, which
 * answers every data frame this way): `response` is what Feishu shows for the click — a toast,
 * a new card in place of the old one, or both — and goes in `data` as base64 of its JSON. Only
 * a card callback (`card.action.trigger`) takes one; for an ordinary event there is nothing to
 * say back, and the frame carries the code alone. The card is Feishu's wrapped form of it,
 * `{ type: "raw", data }` (see FeishuBridge.answerCardAction).
 */
export function ackFor(frame, code = 200, response = null) {
  const body = { code };
  if (response) body.data = Buffer.from(JSON.stringify(response), "utf8").toString("base64");
  return encodeFrame({
    SeqID: frame.SeqID,
    LogID: frame.LogID,
    service: frame.service,
    method: frame.method,
    headers: [...frame.headers, { key: HEADER_KEY_BIZ_RT, value: "0" }],
    payload: Buffer.from(JSON.stringify(body), "utf8"),
  });
}

export const pingFrame = (service) =>
  encodeFrame({ service, method: METHOD_CONTROL, headers: [{ key: HEADER_KEY_TYPE, value: MESSAGE_PING }] });

/**
 * Reassembles an event delivered in fragments. Headers carry `sum` (fragment count) and
 * `seq` (this fragment's index); the payload bytes concatenate in order. Returns the whole
 * event as a Buffer once the last fragment is in, null until then.
 */
export class FragmentCache {
  constructor() {
    this.parts = new Map();
  }

  merge({ messageId, sum, seq, data }) {
    if (!Number.isInteger(sum) || sum <= 0 || !Number.isInteger(seq) || seq < 0 || seq >= sum) {
      throw new Error(`invalid fragment metadata (sum ${sum}, seq ${seq})`);
    }
    let entry = this.parts.get(messageId);
    if (!entry) {
      entry = { slots: new Array(sum).fill(null), at: Date.now() };
      this.parts.set(messageId, entry);
    } else if (entry.slots.length !== sum) {
      this.parts.delete(messageId);
      throw new Error(`fragment sum changed for ${messageId}`);
    }
    entry.slots[seq] = data;
    if (entry.slots.some((slot) => slot === null)) return null;
    this.parts.delete(messageId);
    return Buffer.concat(entry.slots);
  }

  /** Drops fragments that never completed; a partial event older than this is abandoned. */
  prune(maxAgeMs = 120_000) {
    const now = Date.now();
    for (const [id, entry] of this.parts) if (now - entry.at > maxAgeMs) this.parts.delete(id);
  }
}

export const headerKeys = {
  type: HEADER_KEY_TYPE,
  messageId: HEADER_KEY_MESSAGE_ID,
  sum: HEADER_KEY_SUM,
  seq: HEADER_KEY_SEQ,
  traceId: HEADER_KEY_TRACE_ID,
  handshakeStatus: HEADER_KEY_HANDSHAKE_STATUS,
};
