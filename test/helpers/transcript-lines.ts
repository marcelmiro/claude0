/** Transcript records as Claude writes them, one JSON line each. */

export const record = (type: string, content: string | object[], more = {}) =>
  JSON.stringify({ type, timestamp: "2026-12-22T10:00:00.000Z", message: { role: type, content }, ...more });

export const op = (operation: string, content?: string | null, timestamp = "2026-12-20T21:43:30.187Z") =>
  JSON.stringify({ type: "queue-operation", operation, content, timestamp });

export const DEQUEUE = op("dequeue", null);

export const NOTICE = "<task-notification>\n<task-id>b1</task-id></task-notification>";
