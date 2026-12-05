const request = require("supertest");
const express = require("express");

// The two SELECT queries the route runs directly.
const mockExecute = jest.fn();

// The repository lookups the route uses.
const mockFindQueue = jest.fn();
const mockFindEntry = jest.fn();

// Replace the shared pool, so these tests run without MySQL.
jest.mock("../database/db", () => ({
    getPool: () => ({ execute: mockExecute }),
    closePool: jest.fn()
}));

jest.mock("../database/queue-repository", () => ({
    createQueueRepository: () => ({
        findQueue: mockFindQueue,
        findEntry: mockFindEntry
    })
}));

const smartAssistant = require("../smart-assistant");

const app = express();
app.use(express.json());
app.use("/api/smart-assistant", smartAssistant);

// A queue, an entry and the two query results for the happy path.
function waitingEntry(changes = {}) {
    return {
        entryId: 5,
        queueId: 1,
        userId: 7,
        position: 3,
        priority: "medium",
        status: "waiting",
        ...changes
    };
}

// The route reads the service row first, then the history average.
function answerQueries(serviceRows, historyRows) {
    mockExecute
        .mockResolvedValueOnce([serviceRows])
        .mockResolvedValueOnce([historyRows]);
}

beforeEach(() => {
    mockExecute.mockReset();
    mockFindQueue.mockReset();
    mockFindEntry.mockReset();

    mockFindQueue.mockResolvedValue({ queueId: 1, serviceId: 2, status: "open" });
    mockFindEntry.mockResolvedValue(waitingEntry());
});

test.each([
    ["abc", 5],
    [1, "abc"],
    [0, 5],
    [1, 0],
    [-2, 5]
])("rejects the invalid ID pair %p / %p", async (queueId, entryId) => {
    const res = await request(app).get(`/api/smart-assistant/${queueId}/${entryId}`);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/invalid queue or entry id/i);
});

test("returns 404 when the queue does not exist", async () => {
    mockFindQueue.mockResolvedValue(null);
    const res = await request(app).get("/api/smart-assistant/1/5");
    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/queue not found/i);
});

test("returns 404 when the entry does not exist", async () => {
    mockFindEntry.mockResolvedValue(null);
    const res = await request(app).get("/api/smart-assistant/1/5");
    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/entry not found/i);
});

test("returns 404 when the entry belongs to another queue", async () => {
    mockFindEntry.mockResolvedValue(waitingEntry({ queueId: 99 }));
    const res = await request(app).get("/api/smart-assistant/1/5");
    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/entry not found/i);
});

test("returns 400 when the entry is no longer waiting", async () => {
    mockFindEntry.mockResolvedValue(waitingEntry({ status: "served" }));
    const res = await request(app).get("/api/smart-assistant/1/5");
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/not waiting/i);
});

test("returns 404 when the service row is missing", async () => {
    answerQueries([], []);
    const res = await request(app).get("/api/smart-assistant/1/5");
    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/service not found/i);
});

test("estimates from the historical average when records exist", async () => {
    answerQueries(
        [{ name: "Financial Aid", duration: 15 }],
        [{ averageWait: "8.5", totalRecords: 4 }]
    );

    const res = await request(app).get("/api/smart-assistant/1/5");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
        queueId: 1,
        entryId: 5,
        position: 3,
        averageWaitMinutes: 8.5,
        estimatedWaitMinutes: 17,
        dataSource: "historical"
    });
});

test("falls back to the expected duration when there is no history", async () => {
    answerQueries(
        [{ name: "Financial Aid", duration: 15 }],
        [{ averageWait: null, totalRecords: 0 }]
    );

    const res = await request(app).get("/api/smart-assistant/1/5");

    expect(res.status).toBe(200);
    expect(res.body.averageWaitMinutes).toBe(15);
    expect(res.body.estimatedWaitMinutes).toBe(30);
    expect(res.body.dataSource).toBe("expected duration");
});

test("reports no wait for the person at the front", async () => {
    mockFindEntry.mockResolvedValue(waitingEntry({ position: 1 }));
    answerQueries(
        [{ name: "Financial Aid", duration: 15 }],
        [{ averageWait: null, totalRecords: 0 }]
    );

    const res = await request(app).get("/api/smart-assistant/1/5");

    expect(res.status).toBe(200);
    expect(res.body.estimatedWaitMinutes).toBe(0);
});

test("looks the service up by the queue's service ID", async () => {
    answerQueries(
        [{ name: "Financial Aid", duration: 15 }],
        [{ averageWait: null, totalRecords: 0 }]
    );

    await request(app).get("/api/smart-assistant/1/5");

    expect(mockExecute.mock.calls[0][1]).toEqual([2]);
    expect(mockExecute.mock.calls[1][1]).toEqual(["Financial Aid"]);
});

test("returns 500 when the database is unavailable", async () => {
    mockExecute.mockRejectedValueOnce(new Error("connection unavailable"));
    const res = await request(app).get("/api/smart-assistant/1/5");
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/could not calculate/i);
});
