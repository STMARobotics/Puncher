import { createHash, timingSafeEqual } from "node:crypto";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { Fault, key, type Key, type Row } from "./model";
import type { Store } from "./store";
import type { Request } from "./api";

export const BATTLESTATION_PATH = "/api/integrations/battlestation/v1/snapshot";
export const BATTLESTATION_PARAMETER = "/puncher/battlestation-api-token";
type Reader = Pick<Store, "get" | "query">;
const subject = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,255}$/.test(value);
const unavailable = () => new Fault(503, "Attendance snapshot unavailable.");
const ssm = new SSMClient({ maxAttempts: 1 });
let cached: { token: string; until: number } | undefined;

async function serviceToken() {
  if (process.env.BATTLESTATION_TOKEN_PARAMETER !== BATTLESTATION_PARAMETER)
    throw unavailable();
  if (cached && cached.until > Date.now()) return cached.token;
  const result = await ssm.send(
    new GetParameterCommand({
      Name: BATTLESTATION_PARAMETER,
      WithDecryption: true,
    }),
    { abortSignal: AbortSignal.timeout(1500) },
  );
  const token = result.Parameter?.Value;
  if (!token || !/^[A-Za-z0-9_-]{43,200}$/.test(token)) throw unavailable();
  cached = { token, until: Date.now() + 60000 };
  return token;
}

// Deliberately uses only query/get. No attendance, audit, rate or cleanup writes.
export async function battlestationSnapshot(
  db: Reader,
  clock = () => new Date(),
  checkDeadline: () => void = () => {},
) {
  const read = async (k: Key) => {
    checkDeadline();
    const value = await db.get(k);
    checkDeadline();
    return value;
  };
  const candidates: string[] = [],
    seen = new Set<string>();
  const cursors = new Set<string>();
  let cursor: Key | undefined;
  do {
    checkDeadline();
    const page = await db.query("USERS", { index: "GSI1", cursor, limit: 100 });
    checkDeadline();
    for (const item of page.items) {
      if (
        !subject(item.memberId) ||
        item.pk !== `USER#${item.memberId}` ||
        item.sk !== "METADATA" ||
        seen.has(item.memberId)
      )
        throw unavailable();
      seen.add(item.memberId);
      candidates.push(item.memberId);
      // Bound directory discovery as well as the student-only response.
      if (candidates.length > 2000) throw unavailable();
    }
    cursor = page.cursor;
    if (cursor) {
      const value = JSON.stringify(cursor);
      if (cursors.has(value) || cursors.size >= 100) throw unavailable();
      cursors.add(value);
    }
  } while (cursor);

  const directory: {
    googleSubject: string;
    displayName: string;
    active: boolean;
  }[] = [];
  const present: { id: string; cutoff: number }[] = [];
  for (let i = 0; i < candidates.length; i += 12) {
    await Promise.all(
      candidates.slice(i, i + 12).map(async (id) => {
        // The GSI is discovery only. Use authoritative, strongly consistent records.
        const member = await read(key(`USER#${id}`));
        if (!member) return; // Removed members may remain in the index briefly.
        if (
          member.pk !== `USER#${id}` ||
          member.sk !== "METADATA" ||
          member.memberId !== id ||
          !["STUDENT", "MENTOR", "ADMIN"].includes(member.role)
        )
          throw unavailable();
        if (member.role !== "STUDENT") return;
        if (typeof member.active !== "boolean") throw unavailable();
        const stored =
          typeof member.displayName === "string"
            ? member.displayName.trim()
            : "";
        // Older records may use an email as their display name. Never export it.
        const displayName =
          stored && !stored.includes("@") ? stored.slice(0, 100) : "Student";
        directory.push({
          googleSubject: id,
          displayName,
          active: member.active,
        });
        if (directory.length > 500) throw unavailable();
        if (!member.active) return;
        const current = await read(key(`ATTENDANCE#${id}`, "CURRENT"));
        if (
          !current?.sessionId ||
          current.memberId !== id ||
          typeof current.sessionSk !== "string" ||
          !current.sessionSk.startsWith("SHOP#")
        )
          return;
        const session: Row | undefined = await read(
          key(`ATTENDANCE#${id}`, current.sessionSk),
        );
        const cutoff = Math.min(
          Date.parse(current.cutoffAt),
          Date.parse(session?.cutoffAt),
        );
        if (
          !session ||
          session.memberId !== id ||
          session.sessionId !== current.sessionId ||
          session.status !== "active" ||
          session.isMentor === true ||
          session.endedAt ||
          session.forfeitedAt ||
          !Number.isFinite(cutoff) ||
          cutoff <= clock().getTime() ||
          !(Date.parse(session.startedAt) <= clock().getTime())
        )
          return;
        present.push({ id, cutoff });
      }),
    );
  }
  checkDeadline();
  const asOf = clock().getTime();
  const here = present.filter((p) => p.cutoff > asOf);
  const result = {
    schemaVersion: 1,
    source: "puncher",
    asOf: new Date(asOf).toISOString(),
    validUntil: new Date(
      Math.min(asOf + 15000, ...here.map((p) => p.cutoff)),
    ).toISOString(),
    students: directory.sort((a, b) =>
      a.googleSubject.localeCompare(b.googleSubject, "en"),
    ),
    presentGoogleSubjects: here.map((p) => p.id).sort(),
  };
  if (Buffer.byteLength(JSON.stringify(result), "utf8") > 256000)
    throw unavailable();
  return result;
}

export async function battlestationApi(
  req: Request,
  db: Reader,
  readToken = serviceToken,
  clock = () => new Date(),
) {
  const reply = (
    statusCode: number,
    value: unknown,
    extra: Record<string, string> = {},
  ) => ({
    statusCode,
    headers: {
      "content-type": "application/json",
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      ...extra,
    } as Record<string, string>,
    body: JSON.stringify(value),
  });
  if (req.method !== "GET")
    return reply(405, { message: "Read-only endpoint." }, { allow: "GET" });
  const bearer = req.headers.authorization?.match(
    /^Bearer ([A-Za-z0-9_-]{43,200})$/i,
  )?.[1];
  if (!bearer)
    return reply(
      401,
      { message: "Service authorization required." },
      { "www-authenticate": "Bearer" },
    );
  const deadline = Date.now() + 3000;
  const checkDeadline = () => {
    if (Date.now() >= deadline) throw unavailable();
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const work = async () => {
      const expected = await readToken();
      if (!/^[A-Za-z0-9_-]{43,200}$/.test(expected)) throw unavailable();
      const digest = (value: string) =>
        createHash("sha256").update(value).digest();
      if (!timingSafeEqual(digest(bearer), digest(expected)))
        return reply(
          401,
          { message: "Service authorization required." },
          { "www-authenticate": "Bearer" },
        );
      checkDeadline();
      return reply(200, await battlestationSnapshot(db, clock, checkDeadline));
    };
    return await Promise.race([
      work(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(unavailable()), 3000);
      }),
    ]);
  } catch {
    // Never expose upstream errors, tokens, member data or partial directories.
    return reply(503, { message: "Attendance snapshot unavailable." });
  } finally {
    if (timer) clearTimeout(timer);
  }
}
