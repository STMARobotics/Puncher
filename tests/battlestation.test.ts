import { afterEach, expect, it, vi } from "vitest";
import {
  battlestationApi,
  battlestationSnapshot,
  BATTLESTATION_PATH,
} from "../service/battlestation";
import { dispatch } from "../service/api";
import { atomic, MemoryStore, type Store } from "../service/store";
import { key, uid } from "../service/model";
import { device, fixture, seedUser } from "./helpers";

const token = "t".repeat(43);
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
const request = (authorization?: string) => ({
  method: "GET",
  path: BATTLESTATION_PATH,
  headers: { authorization },
});

it("fails closed on token lookup failures and the request deadline", async () => {
  const db = new MemoryStore(),
    query = vi.spyOn(db, "query");
  const failed = await battlestationApi(
    request("Bearer " + token),
    db,
    async () => {
      throw Error("private token lookup detail");
    },
  );
  expect(failed.statusCode).toBe(503);
  expect(failed.body).not.toContain("private");
  expect(query).not.toHaveBeenCalled();
  vi.useFakeTimers();
  const pending = battlestationApi(
    request("Bearer " + token),
    { get: db.get.bind(db), query: () => new Promise(() => {}) },
    async () => token,
  );
  await vi.advanceTimersByTimeAsync(3001);
  expect((await pending).statusCode).toBe(503);
});

it("enforces the UTF-8 response size without truncating a successful directory", async () => {
  const { app, db } = await fixture(undefined, false);
  const candidate = (await db.get(key("USER#member-a")))!;
  const members = Array.from({ length: 500 }, (_, n) => {
    const id = "s".repeat(250) + String(n).padStart(5, "0");
    return {
      ...candidate,
      pk: "USER#" + id,
      memberId: id,
      active: false,
      displayName: "字".repeat(100),
    };
  });
  const response = await battlestationApi(
    request("Bearer " + token),
    {
      get: async (k) => members.find((m) => m.pk === k.pk),
      query: async () => ({ items: members }),
    },
    async () => token,
    app.clock,
  );
  expect(response.statusCode).toBe(503);
  expect(response.body).not.toContain("googleSubject");
});

it("requires the dedicated bearer token before any member reads; cookies cannot substitute", async () => {
  const db = new MemoryStore(),
    get = vi.spyOn(db, "get"),
    query = vi.spyOn(db, "query");
  for (const authorization of [
    undefined,
    "Bearer local-admin",
    "Bearer " + "x".repeat(43),
  ]) {
    const result = await battlestationApi(
      {
        ...request(authorization),
        headers: {
          authorization,
          cookie: "puncher-local-session=admin; puncher-local-device=device",
        },
      },
      db,
      async () => token,
    );
    expect(result.statusCode).toBe(401);
    expect(result.headers["cache-control"]).toBe("private, no-store");
    expect(result.body).not.toContain(token);
  }
  expect(get).not.toHaveBeenCalled();
  expect(query).not.toHaveBeenCalled();
  const write = await battlestationApi(
    { ...request("Bearer " + token), method: "POST" },
    db,
    async () => token,
  );
  expect(write.statusCode).toBe(405);
  expect(write.headers.allow).toBe("GET");
});

it("returns only student identity, name, active status and fresh current presence without writes", async () => {
  const memory = new MemoryStore();
  const { app, db } = await fixture(memory);
  await app.scan(device, "000123", uid());
  await atomic(db, async (tx) => {
    const member = (await tx.get(key("USER#member-b")))!;
    await tx.put({
      ...member,
      active: false,
      displayName: "private@stmarobotics.org",
    });
  });
  const before = structuredClone([...memory.rows.entries()]);
  const commit = vi
    .spyOn(db, "commit")
    .mockRejectedValue(Error("The API must not write"));
  const response = await battlestationApi(
    request("Bearer " + token),
    db,
    async () => token,
    app.clock,
  );
  expect(response.statusCode).toBe(200);
  const data = JSON.parse(response.body);
  expect(data.students).toEqual([
    { googleSubject: "member-a", displayName: "Alex Example", active: true },
    { googleSubject: "member-b", displayName: "Student", active: false },
  ]);
  expect(data.presentGoogleSubjects).toEqual(["member-a"]);
  expect(Date.parse(data.validUntil) - Date.parse(data.asOf)).toBe(15000);
  expect(Object.keys(data).sort()).toEqual([
    "asOf",
    "presentGoogleSubjects",
    "schemaVersion",
    "source",
    "students",
    "validUntil",
  ]);
  expect(response.body).not.toMatch(
    /@|000123|000456|barcode|email|sessionId|credited|secret|AUDIT|pk|sk/,
  );
  expect(commit).not.toHaveBeenCalled();
  expect([...memory.rows.entries()]).toEqual(before);
});

it("paginates discovery and ignores stale index role/active fields in favor of authoritative members", async () => {
  const { app, db } = await fixture(undefined, false);
  for (let n = 0; n < 102; n++)
    await seedUser(db, "extra-" + n, "Example " + n, "STUDENT");
  const query = db.query.bind(db);
  let pages = 0;
  const reader = {
    get: db.get.bind(db),
    query: async (...args: Parameters<Store["query"]>) => {
      pages++;
      const page = await query(...args);
      return {
        ...page,
        items: page.items.map((item) => ({
          ...item,
          role: "MENTOR",
          active: false,
        })),
      };
    },
  };
  const snapshot = await battlestationSnapshot(reader, app.clock);
  expect(pages).toBe(2);
  expect(snapshot.students).toHaveLength(104);
  expect(snapshot.students.every((s) => s.active)).toBe(true);
});

it("excludes checkout, expired, forfeited, stale-pointer, mentor and inactive visits without cleanup", async () => {
  const { app, db, advance, set } = await fixture();
  await app.scan(device, "000123", uid());
  advance(6);
  await app.scan(device, "000123", uid());
  expect(
    (await battlestationSnapshot(db, app.clock)).presentGoogleSubjects,
  ).toEqual([]);
  advance(6);
  await app.scan(device, "000123", uid());
  const pointer = (await db.get(key("ATTENDANCE#member-a", "CURRENT")))!;
  const visit = (await db.get(key("ATTENDANCE#member-a", pointer.sessionSk)))!;
  for (const delta of [
    { status: "completed" },
    { status: "forfeited_missing_checkout" },
    { endedAt: app.clock().toISOString() },
    { isMentor: true },
    { sessionId: "stale" },
  ]) {
    await atomic(db, async (tx) => tx.put({ ...visit, ...delta }));
    expect(
      (await battlestationSnapshot(db, app.clock)).presentGoogleSubjects,
    ).toEqual([]);
  }
  await atomic(db, async (tx) => {
    await tx.put(visit);
    const member = (await tx.get(key("USER#member-a")))!;
    await tx.put({ ...member, active: false });
  });
  expect(
    (await battlestationSnapshot(db, app.clock)).presentGoogleSubjects,
  ).toEqual([]);
  await atomic(db, async (tx) => {
    const member = (await tx.get(key("USER#member-a")))!;
    await tx.put({ ...member, active: true });
  });
  set("2026-06-01T04:59:58.000Z");
  expect((await battlestationSnapshot(db, app.clock)).validUntil).toBe(
    "2026-06-01T05:00:00.000Z",
  );
  set("2026-06-01T05:00:00.000Z");
  expect(
    (await battlestationSnapshot(db, app.clock)).presentGoogleSubjects,
  ).toEqual([]);
  expect((await db.get(key("ATTENDANCE#member-a", "CURRENT")))?.sessionId).toBe(
    pointer.sessionId,
  );
});

it("rejects partial reads, repeating cursors, duplicate identities and oversized directories", async () => {
  const { app, db } = await fixture(undefined, false);
  const fail = (reader: Pick<Store, "get" | "query">) =>
    battlestationApi(
      request("Bearer " + token),
      reader,
      async () => token,
      app.clock,
    );
  const failed = await fail({
    get: async () => {
      throw Error("private upstream detail");
    },
    query: db.query.bind(db),
  });
  expect(failed.statusCode).toBe(503);
  expect(failed.body).not.toContain("private upstream");
  const repeated = await fail({
    get: db.get.bind(db),
    query: async () => ({ items: [], cursor: key("same") }),
  });
  expect(repeated.statusCode).toBe(503);
  const candidate = (await db.get(key("USER#member-a")))!;
  expect(
    (
      await fail({
        get: db.get.bind(db),
        query: async () => ({ items: [candidate, candidate] }),
      })
    ).statusCode,
  ).toBe(503);
  const members = Array.from({ length: 501 }, (_, i) => ({
    ...candidate,
    pk: "USER#synthetic-" + i,
    memberId: "synthetic-" + i,
  }));
  const bounded = await fail({
    get: async (k) => members.find((m) => m.pk === k.pk),
    query: async () => ({ items: members }),
  });
  expect(bounded.statusCode).toBe(503);
  expect(bounded.body).not.toContain("synthetic-");
});

it("rechecks expiry after reads and limits the response to the earliest visit cutoff", async () => {
  const { app, db } = await fixture();
  await app.scan(device, "000123", uid());
  const current = (await db.get(key("ATTENDANCE#member-a", "CURRENT")))!;
  await atomic(db, async (tx) => {
    const visit = (await tx.get(
      key("ATTENDANCE#member-a", current.sessionSk),
    ))!;
    await tx.put({ ...visit, cutoffAt: "2026-05-31T18:00:02.000Z" });
  });
  expect((await battlestationSnapshot(db, app.clock)).validUntil).toBe(
    "2026-05-31T18:00:02.000Z",
  );
  let ticks = 0;
  const clock = () =>
    new Date(
      ++ticks < 3 ? "2026-05-31T18:00:01.000Z" : "2026-05-31T18:00:02.000Z",
    );
  expect(
    (await battlestationSnapshot(db, clock)).presentGoogleSubjects,
  ).toEqual([]);
});

it("keeps the exact route separate from kiosk scope and disabled without configuration", async () => {
  vi.stubEnv("APP_ENV", "local");
  vi.stubEnv("TABLE_NAME", "puncher-test");
  vi.stubEnv("DYNAMODB_ENDPOINT", "http://127.0.0.1:8000");
  vi.stubEnv("LOCAL_AUTH_FIXTURES", "true");
  vi.stubEnv("API_SCOPE", "staff");
  vi.stubEnv("BATTLESTATION_TOKEN_PARAMETER", "");
  const db = new MemoryStore();
  const get = vi.spyOn(db, "get");
  expect((await dispatch(request(), db)).statusCode).toBe(401);
  expect((await dispatch(request("Bearer " + token), db)).statusCode).toBe(503);
  vi.stubEnv("API_SCOPE", "kiosk");
  expect((await dispatch(request("Bearer " + token), db)).statusCode).toBe(403);
  expect(get).not.toHaveBeenCalled();
});
