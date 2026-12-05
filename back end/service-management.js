
const cors = require("cors");
const express = require("express");

// Import the shared MySQL connection.
const pool = require("./database/pool");

// Import the service repository.
const {
    createServiceRepository
} = require("./database/service-repository");

// Import the queue router.
const {
    createQueueRouter
} = require("./queue-management");

// Check one service payload and return the first problem found,
// or null when everything is valid.
function checkServiceInput(body) {
    const { name, description, duration, priority } = body || {};

    if (typeof name !== "string" || !name.trim()) {
        return "Service name is required";
    }
    if (name.trim().length > 100) {
        return "Service name cannot be longer than 100 characters";
    }
    if (typeof description !== "string" || !description.trim()) {
        return "Description is required";
    }
    if (description.trim().length > 500) {
        return "Description cannot be longer than 500 characters";
    }
    if (duration === undefined || duration === null || duration === "") {
        return "Expected duration is required";
    }

    const minutes = Number(duration);
    if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 240 ||
        typeof duration === "boolean") {
        return "Expected duration must be a whole number between 1 and 240";
    }
    if (!["low", "medium", "high"].includes(priority)) {
        return "Priority must be low, medium, or high";
    }
    return null;
}

// Trim the text fields and make duration a number.
function serviceValues(body) {
    return {
        name: body.name.trim(),
        description: body.description.trim(),
        duration: Number(body.duration),
        priority: body.priority
    };
}

// Only accept a positive whole number as a service ID.
function parseServiceId(value) {
    if (!/^[1-9]\d*$/.test(String(value))) {
        return null;
    }
    const id = Number(value);
    return Number.isSafeInteger(id) ? id : null;
}

// Build the service application around a repository.
// The tests pass in a fake repository, so they run without MySQL.
function createServiceApp(repository, options = {}) {
    if (!repository) {
        throw new TypeError("A service repository is required");
    }

    const app = express();
    app.use(express.json());
    app.use(cors());

    // Cache services so the queue router can check service IDs.
    let cache = [];

    // Load the latest services. server.js calls this before listening.
    async function initialize() {
        cache = await repository.list();
        return cache;
    }

    // Homepage.
    app.get("/", (req, res) => {
        res.send("QueueSmart Backend is running!");
    });

    // Mount the queue API.
    // The queue router uses the service cache to validate service IDs.
    if (options.attachQueue !== false) {
        app.use("/api/queue", createQueueRouter(() => cache));
    }

    // GET: Retrieve all services.
    app.get("/api/services", async (req, res) => {
        try {
            const services = await repository.list();
            cache = services;
            res.json(services);
        } catch (error) {
            console.error("Could not load services:", error);
            res.status(500).json({ error: "Could not load services" });
        }
    });

    // POST: Create a service.
    app.post("/api/services", async (req, res) => {
        const problem = checkServiceInput(req.body);
        if (problem) {
            return res.status(400).json({ error: problem });
        }
        try {
            const created = await repository.create(serviceValues(req.body));
            cache.push(created);
            res.status(201).json(created);
        } catch (error) {
            console.error("Could not create service:", error);
            res.status(500).json({ error: "Could not create service" });
        }
    });

    // PUT: Update an existing service.
    app.put("/api/services/:id", async (req, res) => {
        const id = parseServiceId(req.params.id);
        if (id === null) {
            return res.status(400).json({ error: "Valid service ID is required" });
        }

        const problem = checkServiceInput(req.body);
        if (problem) {
            return res.status(400).json({ error: problem });
        }

        try {
            const updated = await repository.update(id, serviceValues(req.body));
            if (!updated) {
                return res.status(404).json({ error: "Service not found" });
            }
            cache = cache.map(item => (item.id === id ? updated : item));
            res.json(updated);
        } catch (error) {
            console.error("Could not update service:", error);
            res.status(500).json({ error: "Could not update service" });
        }
    });

    // DELETE: Remove a service.
    // The Queue rows go with it, because fk_queue_service is ON DELETE CASCADE.
    app.delete("/api/services/:id", async (req, res) => {
        const id = parseServiceId(req.params.id);
        if (id === null) {
            return res.status(400).json({ error: "Valid service ID is required" });
        }

        try {
            const deleted = await repository.remove(id);
            if (!deleted) {
                return res.status(404).json({ error: "Service not found" });
            }
            cache = cache.filter(item => item.id !== id);
            res.json({
                message: "Service deleted successfully",
                service: deleted
            });
        } catch (error) {
            console.error("Could not delete service:", error);
            if (error.code === "ER_ROW_IS_REFERENCED_2" ||
                error.code === "ER_ROW_IS_REFERENCED") {
                return res.status(409).json({
                    error: "This service is referenced by a queue and cannot be deleted"
                });
            }
            res.status(500).json({ error: "Could not delete service" });
        }
    });

    app.initialize = initialize;
    return app;
}

// The default app for server.js. Creating the pool does not open a
// connection until a request or initialize() runs.
const app = createServiceApp(createServiceRepository(pool));
app.createServiceApp = createServiceApp;
app.checkServiceInput = checkServiceInput;

// Export the Express application for server.js.
// Do NOT call app.listen() here.
module.exports = app;
