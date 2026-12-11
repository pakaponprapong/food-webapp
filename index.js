const express = require('express');
const mysql = require('mysql2/promise');
const cors = require('cors');
const path = require('path');

const app = express();
const port = process.env.PORT || 8000; // used only when running locally

app.use(express.json());
app.use(cors());
app.use(express.static(path.join(__dirname, 'public')));

// NOTE (Vercel): HTML files and user.js must live in the /public folder.
// Vercel serves /public from its CDN, so express.static is not needed.
app.get('/', (req, res) => res.redirect('/main.html'));

let conn = null;

/* ------------------------------ helpers ------------------------------ */

const normalizeCategory = (value) => {
    const text = String(value ?? '').trim();
    if (!text) return '';
    const lower = text.toLowerCase();
    if (['meat', 'เนื้อ', 'beef', 'chicken'].includes(lower)) return 'เนื้อ';
    if (['vegetable', 'ผัก'].includes(lower)) return 'ผัก';
    if (['meatball', 'ลูกชิ้น'].includes(lower)) return 'ลูกชิ้น';
    return text;
};

const toMenuRecord = (item, fallbackId) => ({
    id: Number(item?.id ?? fallbackId),
    name: String(item?.name ?? '').trim(),
    price: Number(item?.price ?? 0),
    category: normalizeCategory(item?.category)
});

const getBangkokDate = () => {
    const now = new Date();
    const utc = now.getTime() + (now.getTimezoneOffset() * 60000);
    return new Date(utc + (7 * 60 * 60 * 1000));
};

const getTodayQueueKey = () => {
    const d = getBangkokDate();
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
};

const requireConn = () => {
    if (!conn) {
        throw new Error('Database connection is not available');
    }
};

/* --------------------------- table creation --------------------------- */

const ensureUsersTable = async () => {
    requireConn();
    await conn.query(`
        CREATE TABLE IF NOT EXISTS users (
            id INT AUTO_INCREMENT PRIMARY KEY,
            username VARCHAR(100) NOT NULL UNIQUE,
            password VARCHAR(255) NOT NULL
        )
    `);
};

const ensureMenusTable = async () => {
    requireConn();
    await conn.query(`
        CREATE TABLE IF NOT EXISTS menus (
            id INT AUTO_INCREMENT PRIMARY KEY,
            name VARCHAR(255) NOT NULL,
            price DECIMAL(10,2) NOT NULL DEFAULT 0,
            category VARCHAR(100) NOT NULL
        )
    `);
};

const ensureOrdersTable = async () => {
    requireConn();
    await conn.query(`
        CREATE TABLE IF NOT EXISTS orders (
            id INT AUTO_INCREMENT PRIMARY KEY,
            customerName VARCHAR(255) DEFAULT NULL,
            phone VARCHAR(50) DEFAULT NULL,
            items JSON DEFAULT NULL,
            totalPrice DECIMAL(10,2) DEFAULT 0,
            status VARCHAR(30) DEFAULT 'Awaiting Payment',
            createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
            updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        )
    `);
};

const ensureQueueTable = async () => {
    requireConn();
    await conn.query(`
        CREATE TABLE IF NOT EXISTS queue (
            id INT AUTO_INCREMENT PRIMARY KEY,
            order_id INT NOT NULL,
            queue_number INT NOT NULL,
            day_key VARCHAR(10) NOT NULL,
            status VARCHAR(20) NOT NULL DEFAULT 'Paid',
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            UNIQUE KEY uq_queue_order (order_id),
            UNIQUE KEY uq_queue_day_number (day_key, queue_number)
        )
    `);
};

const ensureQueueConfigTable = async () => {
    requireConn();
    await conn.query(`
        CREATE TABLE IF NOT EXISTS queue_config (
            id INT PRIMARY KEY,
            day_key VARCHAR(10) NOT NULL,
            last_reset_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
    `);

    const today = getTodayQueueKey();
    await conn.query(
        'INSERT INTO queue_config (id, day_key, last_reset_at) VALUES (1, ?, NOW()) ON DUPLICATE KEY UPDATE day_key = VALUES(day_key), last_reset_at = NOW()',
        [today]
    );
};

const ensureDailyQueueState = async () => {
    requireConn();
    const today = getTodayQueueKey();
    const [config] = await conn.query('SELECT day_key FROM queue_config WHERE id = 1');

    if (!config.length || config[0].day_key !== today) {
        await conn.query('DELETE FROM queue WHERE day_key != ?', [today]);
        await conn.query('UPDATE queue_config SET day_key = ?, last_reset_at = NOW() WHERE id = 1', [today]);
    }
};

/* ----------------------------- queue logic ----------------------------- */

const assignQueueNumber = async (orderId, status) => {
    requireConn();

    const normalizedStatus = String(status || 'Awaiting Payment').trim();
    const today = getTodayQueueKey();

    if (!['Paid', 'Queued'].includes(normalizedStatus)) {
        await conn.query('DELETE FROM queue WHERE order_id = ?', [orderId]);
        return null;
    }

    const [existing] = await conn.query('SELECT * FROM queue WHERE order_id = ?', [orderId]);
    if (existing.length) {
        return { queueNumber: existing[0].queue_number, dayKey: existing[0].day_key };
    }

    const [result] = await conn.query(
        'SELECT IFNULL(MAX(queue_number), 0) + 1 AS nextQueueNumber FROM queue WHERE day_key = ?',
        [today]
    );

    const nextQueueNumber = Number(result[0].nextQueueNumber || 1);

    await conn.query(
        'INSERT INTO queue (order_id, queue_number, day_key, status) VALUES (?, ?, ?, ?)',
        [orderId, nextQueueNumber, today, normalizedStatus]
    );

    return { queueNumber: nextQueueNumber, dayKey: today };
};

/* ----------------------------- database ----------------------------- */

const initMySQL = async () => {
    // Set these as environment variables (Vercel > Project > Settings > Environment Variables).
    // Defaults match your local setup.
    conn = mysql.createPool({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'mydb',
        port: Number(process.env.DB_PORT || 3307),
        ssl: process.env.DB_SSL === 'true'
            ? { minVersion: 'TLSv1.2', rejectUnauthorized: true }
            : undefined,
        waitForConnections: true,
        connectionLimit: 5,
        enableKeepAlive: true
    });

    await conn.query('SELECT 1'); // fail early if the DB is unreachable
    console.log('MySQL Connected');
};

// Serverless has no startup step, so connect and create tables on the first request.
let ready = null;
const init = async () => {
    await initMySQL();
    await ensureUsersTable();
    await ensureOrdersTable();
    await ensureQueueTable();
    await ensureQueueConfigTable();
    await ensureDailyQueueState();
    await ensureMenusTable();
};

app.use(async (req, res, next) => {
    try {
        ready = ready || init();
        await ready;
        next();
    } catch (error) {
        ready = null; // allow a retry on the next request
        console.error('Init failed:', error);
        res.status(500).json({
            message: 'Database not ready',
            errorMessage: error.message
        });
    }
});

/* ------------------------------- users ------------------------------- */

// No passwords are returned here
app.get('/users', async (req, res) => {
    try {
        const [rows] = await conn.query('SELECT id, username FROM users');
        res.json(rows);
    } catch (error) {
        console.error('Error fetching users:', error);
        res.status(500).json({
            message: 'Something went wrong',
            errorMessage: error.message
        });
    }
});

// Admin login
app.post('/users', async (req, res) => {
    try {
        const { username, password } = req.body || {};

        if (!username || !password) {
            return res.status(400).json({
                success: false,
                message: 'ชื่อผู้ใช้และรหัสผ่านต้องไม่ว่าง'
            });
        }

        const [rows] = await conn.query(
            'SELECT id, username FROM users WHERE username = ? AND password = ?',
            [username, password]
        );

        if (rows.length > 0) {
            return res.json({
                success: true,
                message: 'เข้าสู่ระบบสำเร็จ',
                user: rows[0]
            });
        }

        return res.status(401).json({
            success: false,
            message: 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง'
        });
    } catch (error) {
        console.error('Error logging in:', error.message);
        return res.status(500).json({
            success: false,
            message: 'เกิดข้อผิดพลาดในการเข้าสู่ระบบ'
        });
    }
});

app.get('/users/:id', async (req, res) => {
    try {
        const [rows] = await conn.query('SELECT id, username FROM users WHERE id = ?', [req.params.id]);
        if (rows.length > 0) {
            res.json(rows[0]);
        } else {
            res.status(404).json({ message: 'User not found' });
        }
    } catch (error) {
        console.error('Error fetching user:', error.message);
        res.status(500).json({
            message: 'Something went wrong',
            errorMessage: error.message
        });
    }
});

app.put('/users/:id', async (req, res) => {
    try {
        const results = await conn.query('UPDATE users SET ? WHERE id = ?', [req.body, req.params.id]);
        res.json({
            message: 'update ok',
            data: results[0]
        });
    } catch (error) {
        res.status(500).json({
            message: 'Something went wrong',
            errorMessage: error.message
        });
    }
});

app.delete('/users/:id', async (req, res) => {
    try {
        const results = await conn.query('DELETE FROM users WHERE id = ?', [req.params.id]);
        res.json({
            message: 'delete ok',
            data: results[0]
        });
    } catch (error) {
        res.status(500).json({
            message: 'Something went wrong',
            errorMessage: error.message
        });
    }
});

/* ------------------------------- orders ------------------------------- */

app.get('/orders', async (req, res) => {
    try {
        const [rows] = await conn.query(
            `SELECT o.*
             FROM orders o
             LEFT JOIN queue q ON q.order_id = o.id
             ORDER BY CASE WHEN q.queue_number IS NULL THEN 1 ELSE 0 END, q.queue_number, o.id DESC`
        );
        res.json(rows);
    } catch (error) {
        console.error('Error fetching orders:', error);
        res.status(500).json({
            message: 'Something went wrong',
            errorMessage: error.message
        });
    }
});

app.get('/queue', async (req, res) => {
    try {
        await ensureDailyQueueState();
        const today = getTodayQueueKey();
        const [rows] = await conn.query(
            `SELECT q.*, o.customerName, o.phone, o.totalPrice, o.status AS orderStatus
             FROM queue q
             JOIN orders o ON o.id = q.order_id
             WHERE q.day_key = ?
             ORDER BY q.queue_number ASC, q.created_at ASC`,
            [today]
        );
        res.json(rows);
    } catch (error) {
        console.error('Error fetching queue:', error);
        res.status(500).json({
            message: 'Something went wrong',
            errorMessage: error.message
        });
    }
});

app.post('/orders', async (req, res) => {
    try {
        const order = req.body || {};
        const status = String(order.status || 'Awaiting Payment').trim();
        const insertData = {
            customerName: order.customerName || '',
            phone: order.phone || '',
            items: JSON.stringify(order.items || []),
            totalPrice: Number(order.totalPrice || 0),
            status
        };

        const results = await conn.query('INSERT INTO orders SET ?', insertData);
        const orderId = results[0].insertId;
        const queueInfo = await assignQueueNumber(orderId, status);

        res.json({
            message: 'order added',
            orderId,
            queueNumber: queueInfo ? queueInfo.queueNumber : null,
            queueDay: queueInfo ? queueInfo.dayKey : null,
            status
        });
    } catch (error) {
        console.error('Error adding order:', error);
        res.status(500).json({
            message: 'Something went wrong',
            errorMessage: error.message
        });
    }
});

app.get('/orders/:id', async (req, res) => {
    try {
        const [rows] = await conn.query('SELECT * FROM orders WHERE id = ?', [req.params.id]);
        if (rows.length > 0) {
            res.json(rows[0]);
        } else {
            res.status(404).json({ message: 'Order not found' });
        }
    } catch (error) {
        console.error('Error fetching order:', error);
        res.status(500).json({
            message: 'Something went wrong',
            errorMessage: error.message
        });
    }
});

app.put('/orders/:id', async (req, res) => {
    try {
        const id = req.params.id;
        const updatedOrder = req.body || {};
        const normalizedStatus = String(updatedOrder.status || 'Awaiting Payment').trim();
        const updateData = {
            ...updatedOrder,
            status: normalizedStatus,
            items: JSON.stringify(updatedOrder.items || [])
        };

        const results = await conn.query('UPDATE orders SET ? WHERE id = ?', [updateData, id]);

        if (normalizedStatus === 'Paid' || normalizedStatus === 'Queued') {
            await assignQueueNumber(id, normalizedStatus);
        } else {
            await conn.query('DELETE FROM queue WHERE order_id = ?', [id]);
        }

        res.json({
            message: 'order updated',
            data: results[0]
        });
    } catch (error) {
        console.error('Error updating order:', error);
        res.status(500).json({
            message: 'Something went wrong',
            errorMessage: error.message
        });
    }
});

app.delete('/orders/:id', async (req, res) => {
    try {
        const id = req.params.id;
        await conn.query('DELETE FROM queue WHERE order_id = ?', [id]);
        const results = await conn.query('DELETE FROM orders WHERE id = ?', [id]);
        res.json({
            message: 'order deleted',
            data: results[0]
        });
    } catch (error) {
        console.error('Error deleting order:', error);
        res.status(500).json({
            message: 'Something went wrong',
            errorMessage: error.message
        });
    }
});

/* ------------------------------- menus ------------------------------- */

app.get(['/menus', '/api/menus'], async (req, res) => {
    try {
        const normalizedCategory = normalizeCategory(req.query.category);

        let query = 'SELECT * FROM menus';
        const params = [];

        if (normalizedCategory) {
            query += ' WHERE category = ?';
            params.push(normalizedCategory);
        }

        query += ' ORDER BY id';
        const [rows] = await conn.query(query, params);
        res.json(rows.map(row => toMenuRecord({ ...row }, row.id)));
    } catch (error) {
        console.error('Error fetching menus:', error);
        res.status(500).json({
            message: 'Something went wrong',
            errorMessage: error.message
        });
    }
});

app.post(['/menus', '/api/menus'], async (req, res) => {
    try {
        const body = req.body || {};
        const category = normalizeCategory(body.category);
        const name = String(body.name ?? '').trim();
        const price = Number(body.price ?? 0);

        if (!name || !category) {
            return res.status(400).json({ message: 'Name and category are required' });
        }

        const [result] = await conn.query(
            'INSERT INTO menus (name, price, category) VALUES (?, ?, ?)',
            [name, price, category]
        );
        const [rows] = await conn.query('SELECT * FROM menus WHERE id = ?', [result.insertId]);
        res.json(toMenuRecord(rows[0], result.insertId));
    } catch (error) {
        console.error('Error creating menu:', error);
        res.status(500).json({
            message: 'Something went wrong',
            errorMessage: error.message
        });
    }
});

app.put(['/menus/:id', '/api/menus/:id'], async (req, res) => {
    try {
        const id = Number(req.params.id);
        const body = req.body || {};
        const name = String(body.name ?? '').trim();
        const price = Number(body.price ?? 0);
        const category = normalizeCategory(body.category);

        if (!name || !category) {
            return res.status(400).json({ message: 'Name and category are required' });
        }

        await conn.query(
            'UPDATE menus SET name = ?, price = ?, category = ? WHERE id = ?',
            [name, price, category, id]
        );
        const [rows] = await conn.query('SELECT * FROM menus WHERE id = ?', [id]);

        if (!rows.length) {
            return res.status(404).json({ message: 'Menu not found' });
        }

        res.json(toMenuRecord(rows[0], id));
    } catch (error) {
        console.error('Error updating menu:', error);
        res.status(500).json({
            message: 'Something went wrong',
            errorMessage: error.message
        });
    }
});

app.delete(['/menus/:id', '/api/menus/:id'], async (req, res) => {
    try {
        const id = Number(req.params.id);
        const [result] = await conn.query('DELETE FROM menus WHERE id = ?', [id]);

        if (result.affectedRows === 0) {
            return res.status(404).json({ message: 'Menu not found' });
        }

        res.json({ message: 'menu deleted' });
    } catch (error) {
        console.error('Error deleting menu:', error);
        res.status(500).json({
            message: 'Something went wrong',
            errorMessage: error.message
        });
    }
});

/* ------------------------------- startup ------------------------------- */

// Local run: node index.js  (Vercel imports the exported app instead)
if (require.main === module) {
    app.listen(port, () => {
        console.log('Http Server is run at port ' + port);
    });
}

module.exports = app;
