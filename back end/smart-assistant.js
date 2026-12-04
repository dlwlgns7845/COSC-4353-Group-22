
const express = require("express");
const router = express.Router();

const db = require("./database/db");
const { createQueueRepository } = require("./database/queue-repository");

const queueRepository = createQueueRepository(db.getPool());

// GET estimated wait time using historical data
router.get("/:queueId/:entryId", async (req, res) => {
    try {
        const queueId = Number(req.params.queueId);
        const entryId = Number(req.params.entryId);

        // Validate IDs
        if (!Number.isInteger(queueId) || queueId <= 0 ||
            !Number.isInteger(entryId) || entryId <= 0) {
            return res.status(400).json({
                error: "Invalid queue or entry ID"
            });
        }

        // Find queue
        const queue = await queueRepository.findQueue(queueId);

        if (!queue) {
            return res.status(404).json({
                error: "Queue not found"
            });
        }

        // Find student's entry
        const entry = await queueRepository.findEntry(entryId);

        if (!entry || entry.queueId !== queueId) {
            return res.status(404).json({
                error: "Queue entry not found"
            });
        }

        if (entry.status !== "waiting") {
            return res.status(400).json({
                error: "This entry is not waiting"
            });
        }

        // Get the service's expected duration
        const [services] = await db.getPool().execute(
            `SELECT name, expected_duration_minutes AS duration
             FROM services
             WHERE service_id = ?`,
            [queue.serviceId]
        );

        if (services.length === 0) {
            return res.status(404).json({
                error: "Service not found"
            });
        }

        // Get average historical wait for successfully served users
        const [history] = await db.getPool().execute(
            `SELECT AVG(wait_minutes) AS averageWait,
                    COUNT(*) AS totalRecords
             FROM QueueHistory
             WHERE service_name = ?
             AND outcome = 'Served'`,
            [services[0].name]
        );

        // Use historical average when available.
        // Otherwise, use the expected service duration.
        let averageWait;
        let dataSource;

        if (Number(history[0].totalRecords) > 0) {
            averageWait = Number(history[0].averageWait);
            dataSource = "historical";
        } else {
            averageWait = Number(services[0].duration);
            dataSource = "expected duration";
        }

        // Estimate wait based on queue position
        const waitingTime = (entry.position - 1) * averageWait;

        res.json({
            queueId: queueId,
            entryId: entryId,
            position: entry.position,
            averageWaitMinutes: averageWait,
            estimatedWaitMinutes: waitingTime,
            dataSource: dataSource
        });

    } catch (error) {
        console.error("Wait-time estimation error:", error);

        res.status(500).json({
            error: "Could not calculate estimated wait time"
        });
    }
});

module.exports = router;
