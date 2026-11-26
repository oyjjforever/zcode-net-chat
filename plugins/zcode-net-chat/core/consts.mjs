// Shared constants for the NetChat plugin.
export const PROTOCOL = 1;
export const VERSION = "0.1.0";

// Fixed discovery port is the single-owner marker; the HTTP port may drift when occupied.
export const UDP_PORT = 47921;
export const HTTP_PORT = 47920;
export const HTTP_PORT_ATTEMPTS = 12;

export const PEER_TTL_MS = 20_000;
export const ANNOUNCE_INTERVAL_MS = 5_000;
export const GOSSIP_INTERVAL_MS = 15_000;
export const PRUNE_INTERVAL_MS = 3_000;

export const MAX_ENVELOPE_BYTES = 768 * 1024;
export const MAX_DATAGRAM_BYTES = 2048;
export const MAX_ID_CHARS = 80;
export const MAX_NAME_CHARS = 60;
export const MAX_ROLE_CHARS = 40;
export const MAX_TITLE_CHARS = 200;
export const MAX_BODY_CHARS = 60_000;
export const MAX_MESSAGE_CHARS = 8_000;
export const MAX_REPLY_CHARS = 16_000;
export const MAX_NOTE_CHARS = 4_000;
export const MAX_HINT_CHARS = 1_024;
export const MAX_TRANSCRIPT_MESSAGES = 2_000;
export const MAX_TRANSCRIPT_CHARS = 300_000;
export const MAX_TRANSCRIPT_TEXT_CHARS = 8_000;
export const MAX_SESSION_TITLE_CHARS = 80;

export const INBOX_LIMIT = 500;
export const OUTBOX_LIMIT = 500;
export const SEEN_LIMIT = 4_000;
export const DELIVER_TIMEOUT_MS = 8_000;
export const LOCAL_TIMEOUT_MS = 120_000;
export const RATE_LIMIT_WINDOW_MS = 60_000;
export const RATE_LIMIT_MAX = 90;

export const KINDS = ["task", "message", "session_share", "reply", "receipt"];
export const RECEIPT_STATUSES = ["accepted", "started", "declined", "failed", "done"];
export const PRIORITIES = ["normal", "high"];
