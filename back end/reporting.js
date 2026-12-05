const express = require("express");
const PDFDocument = require("pdfkit");
const bcrypt = require("bcryptjs");
const db = require("./database/pool");

const router = express.Router();


// Generate PDF report
router.post("/pdf", async (req, res) => {
    try {
        // Authenticate against the database before accessing any report data.
        // Never trust an email or role alone from the browser.
        const { email, password } = req.body || {};
        if (typeof email !== "string" || !email.trim() ||
            typeof password !== "string" || !password) {
            return res.status(401).json({ message: "Admin credentials are required." });
        }

        const [accounts] = await db.execute(
            "SELECT password, role FROM users WHERE email = ? LIMIT 1",
            [email.trim().toLowerCase()]
        );
        const account = accounts[0];
        if (!account || !(await bcrypt.compare(password, account.password))) {
            return res.status(401).json({ message: "Invalid email or password." });
        }
        if (account.role !== "admin") {
            return res.status(403).json({ message: "Only administrators can generate reports." });
        }

        // Get users and their queue history
        const [history] = await db.execute(`
            SELECT u.email, p.full_name,
                   h.service_name, h.wait_minutes,
                   h.outcome, h.completed_at
            FROM users u
            LEFT JOIN UserProfile p ON u.email = p.email
            LEFT JOIN QueueHistory h ON u.email = h.email
            WHERE u.role = 'user'
        `);

        // Get service details and queue activity
        const [services] = await db.execute(`
            SELECT s.service_id, s.name, s.description,
                   s.expected_duration_minutes,
                   s.priority_level,
                   COUNT(e.entry_id) AS total_entries,
                   SUM(CASE WHEN e.status = 'waiting'
                       THEN 1 ELSE 0 END) AS waiting,
                   SUM(CASE WHEN e.status = 'served'
                       THEN 1 ELSE 0 END) AS served,
                   SUM(CASE WHEN e.status = 'canceled'
                       THEN 1 ELSE 0 END) AS canceled
            FROM services s
            LEFT JOIN Queue q ON s.service_id = q.service_id
            LEFT JOIN QueueEntry e ON q.queue_id = e.queue_id
            GROUP BY s.service_id, s.name, s.description,
                     s.expected_duration_minutes, s.priority_level
        `);

        // Get queue statistics
        const [statistics] = await db.execute(`
            SELECT COUNT(*) AS total_visits,
                   COUNT(DISTINCT email) AS unique_users,
                   SUM(CASE WHEN outcome = 'Served'
                       THEN 1 ELSE 0 END) AS total_served,
                   AVG(CASE WHEN outcome = 'Served'
                       THEN wait_minutes END) AS average_wait
            FROM QueueHistory
        `);

        const stats = statistics[0];

        // Create PDF
        const doc = new PDFDocument();

        res.setHeader("Content-Type", "application/pdf");

        res.setHeader(
            "Content-Disposition",
            "attachment; filename=QueueSmart-Report.pdf"
        );

        doc.pipe(res);

        // Report title
        doc.fontSize(24).text("QueueSmart Report", {
            align: "center"
        });

        doc.moveDown();

        // Section 1: Statistics
        doc.fontSize(18).text("Queue Statistics");
        doc.moveDown(0.5);

        doc.fontSize(12);
        doc.text(`Completed queue visits: ${stats.total_visits}`);
        doc.text(`Unique users: ${stats.unique_users}`);
        doc.text(`Total visits served: ${stats.total_served || 0}`);

        const averageWait = stats.average_wait === null
            ? "N/A"
            : Number(stats.average_wait).toFixed(2) + " minutes";

        doc.text(`Average wait time: ${averageWait}`);

        doc.moveDown();

        // Section 2: Service details
        doc.fontSize(18).text("Service Details");
        doc.moveDown(0.5);

        for (const service of services) {
            doc.fontSize(12);
            doc.text(`Service: ${service.name}`);
            doc.text(`Description: ${service.description}`);
            doc.text(`Duration: ${service.expected_duration_minutes} minutes`);
            doc.text(`Priority: ${service.priority_level}`);
            doc.text(`Total entries: ${service.total_entries}`);
            doc.text(`Waiting: ${service.waiting}`);
            doc.text(`Served: ${service.served}`);
            doc.text(`Canceled: ${service.canceled}`);

            doc.moveDown();
        }

        // Section 3: User history
        doc.fontSize(18).text("User Participation History");
        doc.moveDown(0.5);

        for (const user of history) {
            doc.fontSize(12);
            doc.text(`Name: ${user.full_name || "N/A"}`);
            doc.text(`Email: ${user.email}`);

            if (user.service_name) {
                doc.text(`Service: ${user.service_name}`);
                doc.text(`Wait time: ${user.wait_minutes} minutes`);
                doc.text(`Outcome: ${user.outcome}`);
                doc.text(`Date: ${user.completed_at}`);
            } else {
                doc.text("No completed queue history.");
            }

            doc.moveDown();
        }

        // Finish PDF
        doc.end();

    } catch (error) {
        console.error(error);

        if (!res.headersSent) {
            res.status(500).json({
                message: "Could not generate report."
            });
        } else {
            res.destroy(error);
        }
    }
});

module.exports = router;