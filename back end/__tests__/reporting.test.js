const express = require("express");
const request = require("supertest");
const bcrypt = require("bcryptjs");

// The report endpoint is tested without requiring a running MySQL server.
jest.mock("../database/pool", () => ({ execute: jest.fn() }));
const db = require("../database/pool");
const reporting = require("../reporting");

const app = express();
app.use(express.json());
app.use("/api/reports", reporting);

const credentials = { email: "admin@example.test", password: "test-password" };
const passwordHash = bcrypt.hashSync(credentials.password, 4);
const account = role => [[{ password: passwordHash, role }], []];

function parsePDF(response, callback) {
    const chunks = [];
    response.on("data", chunk => chunks.push(Buffer.from(chunk)));
    response.on("end", () => callback(null, Buffer.concat(chunks)));
    response.on("error", callback);
}

beforeEach(() => {
    db.execute.mockReset();
});

afterEach(() => {
    jest.restoreAllMocks();
});

describe("POST /api/reports/pdf", () => {
    test.each([
        {},
        { role: "admin" },
        { email: credentials.email },
        { email: 123, password: credentials.password },
        { email: "  ", password: credentials.password },
        { email: credentials.email, password: 123 }
    ])("rejects missing or invalid credentials: %j", async body => {
        const response = await request(app).post("/api/reports/pdf").send(body);
        expect(response.status).toBe(401);
        expect(db.execute).not.toHaveBeenCalled();
    });

    test("rejects an unknown account", async () => {
        db.execute.mockResolvedValueOnce([[], []]);
        const response = await request(app).post("/api/reports/pdf").send(credentials);
        expect(response.status).toBe(401);
        expect(db.execute).toHaveBeenCalledTimes(1);
    });

    test("rejects an incorrect administrator password", async () => {
        db.execute.mockResolvedValueOnce(account("admin"));
        const response = await request(app).post("/api/reports/pdf")
            .send({ ...credentials, password: "incorrect" });
        expect(response.status).toBe(401);
        expect(db.execute).toHaveBeenCalledTimes(1);
    });

    test("rejects a regular user even when the request claims admin role", async () => {
        db.execute.mockResolvedValueOnce(account("user"));
        const response = await request(app).post("/api/reports/pdf")
            .send({ ...credentials, role: "admin" });
        expect(response.status).toBe(403);
        expect(db.execute).toHaveBeenCalledTimes(1);
    });

    test("generates a PDF for an authenticated admin with report data", async () => {
        db.execute
            .mockResolvedValueOnce(account("admin"))
            .mockResolvedValueOnce([[{
                email: "customer@example.test", full_name: "Test Customer",
                service_name: "Registration", wait_minutes: 5,
                outcome: "Served", completed_at: "2026-12-01"
            }, { email: "new@example.test", full_name: null, service_name: null }], []])
            .mockResolvedValueOnce([[{
                name: "Registration", description: "Registration desk",
                expected_duration_minutes: 10, priority_level: "normal",
                total_entries: 3, waiting: 1, served: 1, canceled: 1
            }], []])
            .mockResolvedValueOnce([[{
                total_visits: 2, unique_users: 2, total_served: 1, average_wait: 5
            }], []]);

        const response = await request(app).post("/api/reports/pdf")
            .send({ ...credentials, email: " ADMIN@EXAMPLE.TEST " })
            .buffer(true).parse(parsePDF);

        expect(response.status).toBe(200);
        expect(response.headers["content-type"]).toMatch(/^application\/pdf/);
        expect(response.headers["content-disposition"]).toContain("QueueSmart-Report.pdf");
        expect(response.body.subarray(0, 5).toString()).toBe("%PDF-");
        expect(response.body.toString("latin1")).toContain("%%EOF");
        expect(db.execute).toHaveBeenCalledTimes(4);
        expect(db.execute).toHaveBeenNthCalledWith(1,
            "SELECT password, role FROM users WHERE email = ? LIMIT 1",
            [credentials.email]);
        expect(db.execute.mock.calls[1][0]).toContain("QueueHistory");
        expect(db.execute.mock.calls[2][0]).toContain("QueueEntry");
        expect(db.execute.mock.calls[3][0]).toContain("average_wait");
    });

    test("generates a valid PDF when no queue history or services exist", async () => {
        db.execute
            .mockResolvedValueOnce(account("admin"))
            .mockResolvedValueOnce([[], []])
            .mockResolvedValueOnce([[], []])
            .mockResolvedValueOnce([[{
                total_visits: 0, unique_users: 0, total_served: null, average_wait: null
            }], []]);
        const response = await request(app).post("/api/reports/pdf")
            .send(credentials).buffer(true).parse(parsePDF);
        expect(response.status).toBe(200);
        expect(response.body.subarray(0, 5).toString()).toBe("%PDF-");
        expect(db.execute).toHaveBeenCalledTimes(4);
    });

    test("returns a server error if the account lookup fails", async () => {
        jest.spyOn(console, "error").mockImplementation(() => {});
        db.execute.mockRejectedValueOnce(new Error("Database unavailable"));
        const response = await request(app).post("/api/reports/pdf").send(credentials);
        expect(response.status).toBe(500);
        expect(response.body.message).toBe("Could not generate report.");
        expect(db.execute).toHaveBeenCalledTimes(1);
    });

    test("returns a server error if a report query fails", async () => {
        jest.spyOn(console, "error").mockImplementation(() => {});
        db.execute.mockResolvedValueOnce(account("admin"))
            .mockRejectedValueOnce(new Error("Report query failed"));
        const response = await request(app).post("/api/reports/pdf").send(credentials);
        expect(response.status).toBe(500);
        expect(response.body.message).toBe("Could not generate report.");
        expect(db.execute).toHaveBeenCalledTimes(2);
    });
});
