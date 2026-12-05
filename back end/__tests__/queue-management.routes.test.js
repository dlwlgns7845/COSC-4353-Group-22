const request = require("supertest");
const express = require("express");

// The history module writes to MySQL, so it is replaced here.
// queue-management.js only uses addRecord from it.
jest.mock("../history", () => ({
    addRecord: jest.fn(async () => undefined)
}));

const { addRecord } = require("../history");
const { createQueueRouter } = require("../queue-management");

const priorityRank = { high: 1, medium: 2, low: 3 };

// A fake queue repository that keeps everything in memory, so these
// tests run without MySQL. It only has the methods the router calls.
function fakeRepository() {
    let queues = [];
    let entries = [];
    let nextQueueId = 1;
    let nextEntryId = 1;

    function renumber(queueId) {
        entries
            .filter(e => e.queueId === queueId && e.status === "waiting")
            .sort((a, b) =>
                priorityRank[a.priority] - priorityRank[b.priority] ||
                a.entryId - b.entryId)
            .forEach((entry, index) => {
                entry.position = index + 1;
            });
    }

    return {
        listQueues: jest.fn(async () => queues.map(q => ({ ...q }))),

        findQueue: jest.fn(async queueId => {
            const found = queues.find(q => q.queueId === queueId);
            return found ? { ...found } : null;
        }),

        createQueue: jest.fn(async serviceId => {
            const queue = {
                queueId: nextQueueId++,
                serviceId,
                status: "open",
                createdAt: "2026-12-04T00:00:00"
            };
            queues.push(queue);
            return { ...queue };
        }),

        setQueueStatus: jest.fn(async (queueId, status) => {
            const queue = queues.find(q => q.queueId === queueId);
            if (!queue) return null;
            queue.status = status;
            return { ...queue };
        }),

        addEntry: jest.fn(async (queueId, userId, priority) => {
            const entry = {
                entryId: nextEntryId++,
                queueId,
                userId,
                position: 0,
                priority: priority || "medium",
                joinTime: "2026-12-04T00:00:00",
                status: "waiting"
            };
            entries.push(entry);
            renumber(queueId);
            return { ...entry };
        }),

        findEntry: jest.fn(async entryId => {
            const found = entries.find(e => e.entryId === entryId);
            return found ? { ...found } : null;
        }),

        setEntryStatus: jest.fn(async (entryId, status) => {
            const entry = entries.find(e => e.entryId === entryId);
            if (!entry) return null;
            entry.status = status;
            entry.position = 0;
            renumber(entry.queueId);
            return { ...entry };
        }),

        listEntries: jest.fn(async queueId => entries
            .filter(e => e.queueId === queueId && e.status === "waiting")
            .sort((a, b) => a.position - b.position)
            .map(e => ({ ...e }))),

        listAllEntries: jest.fn(async queueId => entries
            .filter(e => e.queueId === queueId)
            .map(e => ({ ...e }))),

        serveNext: jest.fn(async function (queueId) {
            const next = entries
                .filter(e => e.queueId === queueId && e.status === "waiting")
                .sort((a, b) => a.position - b.position)[0];
            if (!next) return null;
            return this.setEntryStatus(next.entryId, "served");
        }),

        getHistoryDetails: jest.fn(async () => ({
            email: "student@example.test",
            serviceName: "Financial Aid",
            waitMinutes: 5
        }))
    };
}

const services = [
    { id: 1, name: "Financial Aid", duration: 15, priority: "medium" }
];

let app;
let repository;

beforeEach(() => {
    addRecord.mockClear();
    repository = fakeRepository();
    app = express();
    app.use(express.json());
    app.use("/api/queue", createQueueRouter(() => services, repository));
});

// Create one open queue and return its ID.
async function openQueue() {
    const res = await request(app).post("/api/queue").send({ serviceId: 1 });
    return res.body.queueId;
}

describe("GET /api/queue", () => {
    test("returns every queue", async () => {
        await openQueue();
        const res = await request(app).get("/api/queue");
        expect(res.status).toBe(200);
        expect(res.body).toHaveLength(1);
        expect(res.body[0]).toMatchObject({ serviceId: 1, status: "open" });
    });

    test("returns 500 when the database is unavailable", async () => {
        repository.listQueues.mockRejectedValueOnce(new Error("no connection"));
        const res = await request(app).get("/api/queue");
        expect(res.status).toBe(500);
        expect(res.body.error).toMatch(/could not load queues/i);
    });
});

describe("POST /api/queue", () => {
    test("creates a queue for an existing service", async () => {
        const res = await request(app).post("/api/queue").send({ serviceId: 1 });
        expect(res.status).toBe(201);
        expect(res.body).toMatchObject({ queueId: 1, serviceId: 1, status: "open" });
    });

    test.each([["abc"], [0], [-1], [1.5], [undefined]])(
        "rejects the invalid service ID %p",
        async serviceId => {
            const res = await request(app).post("/api/queue").send({ serviceId });
            expect(res.status).toBe(400);
            expect(res.body.error).toMatch(/valid service id/i);
        }
    );

    test("returns 404 when the service does not exist", async () => {
        const res = await request(app).post("/api/queue").send({ serviceId: 99 });
        expect(res.status).toBe(404);
        expect(res.body.error).toMatch(/service not found/i);
    });

    test("returns 500 when the insert fails", async () => {
        repository.createQueue.mockRejectedValueOnce(new Error("insert failed"));
        const res = await request(app).post("/api/queue").send({ serviceId: 1 });
        expect(res.status).toBe(500);
    });
});

describe("POST /api/queue/:id/entries", () => {
    test("puts a user in the queue and numbers the position", async () => {
        const queueId = await openQueue();

        const first = await request(app)
            .post(`/api/queue/${queueId}/entries`)
            .send({ userId: 7 });
        expect(first.status).toBe(201);
        expect(first.body).toMatchObject({ userId: 7, priority: "medium", position: 1 });

        const second = await request(app)
            .post(`/api/queue/${queueId}/entries`)
            .send({ userId: 8 });
        expect(second.body.position).toBe(2);
    });

    test("puts a high priority user in front", async () => {
        const queueId = await openQueue();
        await request(app).post(`/api/queue/${queueId}/entries`)
            .send({ userId: 7, priority: "low" });
        const rushed = await request(app).post(`/api/queue/${queueId}/entries`)
            .send({ userId: 8, priority: "high" });
        expect(rushed.body.position).toBe(1);
    });

    test("rejects a malformed queue ID", async () => {
        const res = await request(app).post("/api/queue/abc/entries").send({ userId: 7 });
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/valid queue id/i);
    });

    test("rejects a malformed user ID", async () => {
        const queueId = await openQueue();
        const res = await request(app)
            .post(`/api/queue/${queueId}/entries`)
            .send({ userId: "nobody" });
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/valid user id/i);
    });

    test("returns 404 for a queue that does not exist", async () => {
        const res = await request(app).post("/api/queue/999/entries").send({ userId: 7 });
        expect(res.status).toBe(404);
        expect(res.body.error).toMatch(/queue not found/i);
    });

    test("refuses to add anyone to a closed queue", async () => {
        const queueId = await openQueue();
        await request(app).put(`/api/queue/${queueId}/status`).send({ status: "closed" });
        const res = await request(app)
            .post(`/api/queue/${queueId}/entries`)
            .send({ userId: 7 });
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/closed/i);
    });

    test("rejects an unknown priority", async () => {
        const queueId = await openQueue();
        const res = await request(app)
            .post(`/api/queue/${queueId}/entries`)
            .send({ userId: 7, priority: "urgent" });
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/low, medium, or high/i);
    });

    test("returns 500 when the insert fails", async () => {
        const queueId = await openQueue();
        repository.addEntry.mockRejectedValueOnce(new Error("insert failed"));
        const res = await request(app)
            .post(`/api/queue/${queueId}/entries`)
            .send({ userId: 7 });
        expect(res.status).toBe(500);
    });
});

describe("GET /api/queue/:id/entries", () => {
    test("lists everyone in the queue", async () => {
        const queueId = await openQueue();
        await request(app).post(`/api/queue/${queueId}/entries`).send({ userId: 7 });
        const res = await request(app).get(`/api/queue/${queueId}/entries`);
        expect(res.status).toBe(200);
        expect(res.body).toHaveLength(1);
    });

    test("rejects a malformed queue ID", async () => {
        const res = await request(app).get("/api/queue/abc/entries");
        expect(res.status).toBe(400);
    });

    test("returns 404 for a queue that does not exist", async () => {
        const res = await request(app).get("/api/queue/999/entries");
        expect(res.status).toBe(404);
    });

    test("returns 500 when the read fails", async () => {
        const queueId = await openQueue();
        repository.listAllEntries.mockRejectedValueOnce(new Error("read failed"));
        const res = await request(app).get(`/api/queue/${queueId}/entries`);
        expect(res.status).toBe(500);
    });
});

describe("PUT /api/queue/:id/status", () => {
    test("closes and reopens a queue", async () => {
        const queueId = await openQueue();

        const closed = await request(app)
            .put(`/api/queue/${queueId}/status`)
            .send({ status: "closed" });
        expect(closed.status).toBe(200);
        expect(closed.body.queue.status).toBe("closed");

        const reopened = await request(app)
            .put(`/api/queue/${queueId}/status`)
            .send({ status: "open" });
        expect(reopened.body.queue.status).toBe("open");
    });

    test("rejects a malformed queue ID", async () => {
        const res = await request(app).put("/api/queue/abc/status").send({ status: "open" });
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/valid queue id/i);
    });

    test("rejects an unknown status", async () => {
        const queueId = await openQueue();
        const res = await request(app)
            .put(`/api/queue/${queueId}/status`)
            .send({ status: "paused" });
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/open or closed/i);
    });

    test("returns 404 for a queue that does not exist", async () => {
        const res = await request(app).put("/api/queue/999/status").send({ status: "open" });
        expect(res.status).toBe(404);
    });

    test("returns 500 when the update fails", async () => {
        const queueId = await openQueue();
        repository.setQueueStatus.mockRejectedValueOnce(new Error("update failed"));
        const res = await request(app)
            .put(`/api/queue/${queueId}/status`)
            .send({ status: "closed" });
        expect(res.status).toBe(500);
    });
});

describe("DELETE /api/queue/:queueId/entries/:entryId", () => {
    test("cancels an entry and records it in the history", async () => {
        const queueId = await openQueue();
        const entry = await request(app)
            .post(`/api/queue/${queueId}/entries`)
            .send({ userId: 7 });

        const res = await request(app)
            .delete(`/api/queue/${queueId}/entries/${entry.body.entryId}`);

        expect(res.status).toBe(200);
        expect(res.body.entry.status).toBe("canceled");
        expect(addRecord).toHaveBeenCalledWith(
            expect.objectContaining({ outcome: "Left queue" })
        );
    });

    test("rejects malformed IDs", async () => {
        const res = await request(app).delete("/api/queue/abc/entries/xyz");
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/valid queue and entry ids/i);
    });

    test("returns 404 for an entry that does not exist", async () => {
        const queueId = await openQueue();
        const res = await request(app).delete(`/api/queue/${queueId}/entries/999`);
        expect(res.status).toBe(404);
    });

    test("returns 404 when the entry belongs to another queue", async () => {
        const first = await openQueue();
        const second = await openQueue();
        const entry = await request(app)
            .post(`/api/queue/${first}/entries`)
            .send({ userId: 7 });

        const res = await request(app)
            .delete(`/api/queue/${second}/entries/${entry.body.entryId}`);
        expect(res.status).toBe(404);
    });

    test("refuses to cancel an entry that is not waiting", async () => {
        const queueId = await openQueue();
        const entry = await request(app)
            .post(`/api/queue/${queueId}/entries`)
            .send({ userId: 7 });
        await request(app).post(`/api/queue/${queueId}/serve`);

        const res = await request(app)
            .delete(`/api/queue/${queueId}/entries/${entry.body.entryId}`);
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/cannot be canceled/i);
    });

    test("skips the history record when no details are found", async () => {
        const queueId = await openQueue();
        const entry = await request(app)
            .post(`/api/queue/${queueId}/entries`)
            .send({ userId: 7 });
        repository.getHistoryDetails.mockResolvedValueOnce(null);

        const res = await request(app)
            .delete(`/api/queue/${queueId}/entries/${entry.body.entryId}`);
        expect(res.status).toBe(200);
        expect(addRecord).not.toHaveBeenCalled();
    });

    test("returns 500 when the cancel fails", async () => {
        const queueId = await openQueue();
        const entry = await request(app)
            .post(`/api/queue/${queueId}/entries`)
            .send({ userId: 7 });
        repository.setEntryStatus.mockRejectedValueOnce(new Error("update failed"));

        const res = await request(app)
            .delete(`/api/queue/${queueId}/entries/${entry.body.entryId}`);
        expect(res.status).toBe(500);
    });
});

describe("POST /api/queue/:id/serve", () => {
    test("serves the person at the front and returns who is left", async () => {
        const queueId = await openQueue();
        await request(app).post(`/api/queue/${queueId}/entries`).send({ userId: 7 });
        await request(app).post(`/api/queue/${queueId}/entries`).send({ userId: 8 });

        const res = await request(app).post(`/api/queue/${queueId}/serve`);

        expect(res.status).toBe(200);
        expect(res.body.servedEntry).toMatchObject({ userId: 7, status: "served" });
        expect(res.body.remainingEntries).toHaveLength(1);
        expect(res.body.remainingEntries[0]).toMatchObject({ userId: 8, position: 1 });
        expect(addRecord).toHaveBeenCalledWith(
            expect.objectContaining({ outcome: "Served" })
        );
    });

    test("rejects a malformed queue ID", async () => {
        const res = await request(app).post("/api/queue/abc/serve");
        expect(res.status).toBe(400);
    });

    test("returns 404 for a queue that does not exist", async () => {
        const res = await request(app).post("/api/queue/999/serve");
        expect(res.status).toBe(404);
        expect(res.body.error).toMatch(/queue not found/i);
    });

    test("returns 500 when the update fails", async () => {
        const queueId = await openQueue();
        await request(app).post(`/api/queue/${queueId}/entries`).send({ userId: 7 });
        repository.serveNext.mockRejectedValueOnce(new Error("update failed"));

        const res = await request(app).post(`/api/queue/${queueId}/serve`);
        expect(res.status).toBe(500);
    });
});
